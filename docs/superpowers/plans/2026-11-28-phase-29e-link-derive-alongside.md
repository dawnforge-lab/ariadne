# Phase 29e — Link Derivations Alongside the Rules — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `deriveClickDepth → deriveLinkCounts → deriveLinkScore` run as a background chain beside the page rules, the other derivations and the independent query rules. Only the query rules that read their columns, and the metric phase, wait for them. The judgement stays identical, and a 50k first judgement gets at least 50 s faster.

**Architecture:** `runRules` starts the chain as a never-rejecting promise right after the issues-delete transaction. The foreground runs as today, but the query rules flagged `readsLinkDerivations` move to the end of the query phase. The run waits once, at a single point, before those rules. A chain failure surfaces at that wait. A foreground failure waits for the chain to settle, then throws, naming both failures if both happened. New gate tooling measures first judgements on fresh `create database … template …` copies of one unjudged crawl, alternating main and the branch.

**Tech Stack:** TypeScript strict ESM, Node 22, Postgres 16, drizzle-orm (node-postgres pool), vitest.

**Spec:** `docs/superpowers/specs/2026-11-27-phase-29e-link-derive-alongside-design.md` (owner-approved 2026-11-28, "Yes go ahead").

## Global Constraints

- Hard rules 3, 6 and 7 (`CLAUDE.md`): the derivations stay SQL, nothing loads `links`, and there are no silent fallbacks. Every failure throws with a message naming what broke.
- The owner's standing rule: "Do not create fallbacks, we want transparent errors that can be fixed not hiding them".
- No rule's SQL changes. `RULESET_VERSION` stays `0.29.0`.
- No pool change and no new setting. `src/db/client.ts` keeps `max: 10`.
- The chain runs in this order, one derivation after another: `deriveClickDepth`, `deriveLinkCounts`, `deriveLinkScore`. The foreground keeps `deriveUrlParams`, `deriveSchemaValidation` and `deriveSitemapHreflang` in that order, at today's place.
- The run waits for the whole chain once. The wait point is after the last independent query rule and before the first deferred one. It is reached even when no deferred rule runs, for example on a list crawl.
- `runRules` never settles, whether it returns or throws, while the chain is running.
- Error text:
  - A chain failure alone: `derivation '<name>' threw`, with `cause`. This is unchanged from today.
  - Both failed: the first line is `<fg first line>: <fg cause first line> — and <chain first line>: <chain cause first line>`. Each `: <cause first line>` part appears only when that error has an `Error` cause. `cause` is an `AggregateError([foregroundError, chainError], "the foreground and the background chain both failed")`.
- `RunSummary` gains `derivedWaitMs: number`. It is `0` exactly when the chain had settled by the time the run reached the wait point. `derivedMs` still has one key per derivation (six), though their order may change.
- Gate constants live in `scripts/gate-derive-checks.ts`, each stated once: `GATE_LINK_DERIVE_MS = 60_000` and `GATE_CLICK_DEPTH_MS = 30_000` (both now warnings), `GATE_DERIVED_WAIT_MS = 5_000` (hard), and `GATE_FIRST_JUDGEMENT_SAVING_MS = 50_000` (hard).
- Gate heap cap: `ARIADNE_HEAP_MB=384` and `node --max-old-space-size=384 --import tsx …`.
- Gate databases are named `ariadne_gate29e…`. A script drops only the databases it created in the same process. Dropping the base database needs the owner's OK.
- Migrations only via drizzle-kit and `npm run db:migrate`. None are expected in this phase.
- Commits are conventional and end with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01LcXJUXzNFJZmzcTSA6omG2
  ```
  Update the serena `roadmap` memory after each commit.

## Review Focus

These are the five failure modes most likely to bite. Each has its test in the task that owns the code.

1. **A list crawl.** The deferred rules are all `needsSpider`, so all are skipped. The run must still wait for the chain before the metric phase, and must not return while the chain writes. Test: Task 3, Step 1, `waits for the chain on a list crawl where no deferred rule runs`.
2. **Two runs over two crawls at once in one process**, sharing one pool and each holding up to two clients. Neither may deadlock, and each must equal its solo result. Test: Task 3, `two concurrent runs over two crawls each equal their solo judgement`.
3. **The chain fails before the foreground reaches the wait, and the foreground itself succeeds.** The independent rules' findings stay on disk, `rules_run_at` stays null, and the error names the derivation. Test: Task 3, `a chain failure surfaces at the wait, after the independent rules' findings are flushed`.
4. **The gate script's "every timed derivation reported" check still holds.** `derivedMs` must carry all six keys although three are written by the background chain. Test: Task 3, `derivedMs names all six derivations`.
5. **A crawl with no links rows.** The chain runs over nothing in the background, and the summary and judgement are unchanged. Test: Task 3, `a crawl with no links judges the same with the chain in the background`.

---

### Task 1: First-judgement gate tooling

The tooling comes first because the spec's first step is to re-measure main before anything changes (Task 2). The same procedure becomes clause 4 and clause 5 of the gate in Task 5.

**Files:**
- Modify: `scripts/gate-rules.ts`. Add the `--stop-before-rules` flag and add `crawlId` to the `--json-out` object.
- Create: `scripts/gate-judgement.ts`, which exports and compares findings and metrics.
- Create: `scripts/gate-first-judgement.ts`, which judges template copies, alternating the main and branch checkouts.
- Test: `test/scripts/gate-judgement.test.ts`, `test/scripts/gate-first-judgement.test.ts`

**Interfaces:**
- Produces:
  - `scripts/gate-judgement.ts`:
    - CLI: `--export --crawl <id> --out <file> [--smoke]` and `--compare <a> <b>`.
    - Exports `compareJudgementFiles(a: string, b: string): Promise<{ differences: number; listed: string[] }>`.
  - `scripts/gate-first-judgement.ts`:
    - CLI: `--template <db> --crawl <id> --main <dir> --branch <dir> --out <dir> [--runs <n>]`, default 2.
    - Exports `runOrder(runs: number): Array<"main" | "branch">` and `copyName(n: number): string`.
    - Exports `firstJudgementVerdict(results: RunResult[]): { mainMeanMs: number; branchMeanMs: number; failures: string[] }`.
    - `interface RunResult { side: "main" | "branch"; rulesMs: number; derivedWaitMs: number | null; derivedSame: boolean; judgementSame: boolean }`
  - `scripts/gate-rules.ts --stop-before-rules`: crawls and renders, writes `--json-out` with `crawlId`, exits 0 before the rules phase, and says it is NOT the gate in the header and on the verdict line.

- [ ] **Step 1: Write the failing tests**

`test/scripts/gate-judgement.test.ts`:
- `compare reports no difference for identical exports`
- `compare lists a finding present in one export only, and a metric value that differs`: assert `differences === 2` and that `listed` names the rule id and the metric id.
- `compare treats exports as multisets: the same finding twice versus once differs`
- `export refuses a database whose name does not start with ariadne_gate unless --smoke`

These run on the dev DB with `--smoke` over a crawl the test creates and deletes. Build that crawl the way `test/scripts/gate-derived.test.ts` does.

`test/scripts/gate-first-judgement.test.ts` (pure, no DB):
- `runOrder(2)` equals `["main", "branch", "main", "branch"]`.
- `copyName(3)` starts with `"ariadne_gate29e_copy_"` and contains `3`.
- `firstJudgementVerdict` passes when the branch mean is exactly 50 000 ms below main's.
- It fails, naming the saving and both means, when the branch is 49 999 ms below.
- It fails naming the run when any run has `derivedSame` or `judgementSame` false.
- It fails when a branch run has `derivedWaitMs > 5_000`. It ignores `derivedWaitMs` on main runs, which report `null`.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run test/scripts/gate-judgement.test.ts test/scripts/gate-first-judgement.test.ts`
Expected: FAIL, because the modules do not exist.

- [ ] **Step 3: Implement `scripts/gate-judgement.ts`**

Follow `scripts/gate-derived.ts`'s structure: safety prefix, server-side cursor, streaming write, streaming merge compare, first 20 listed.
- Each export line is one JSON object:
  - findings: `{kind:"issue", ruleId, pageUrl, severity, dedupeKey, details}`, ordered by `rule_id, details->>'pageUrl', dedupe_key, details::text` with `collate "C"`;
  - then metrics: `{kind:"metric", metricId, scope, scopeValue, value}`, ordered by `metric_id, scope, scope_value`.
- Compare is exact line equality after sorting, so a multiset difference shows as a line present on one side.
- Import `MAX_LISTED_DIFFERENCES` from `scripts/gate-derived.ts` rather than restating 20.

- [ ] **Step 4: Implement `scripts/gate-first-judgement.ts`**

Runs alternate as `runOrder(runs)`. For run *n*:
1. Through an admin connection (`DATABASE_URL` with its path replaced by `/postgres`), run `create database "<copyName(n)>" template "<template>"`.
2. Spawn `node --max-old-space-size=384 --import tsx scripts/gate-rules.ts --json-out <out>/run-<n>-<side>.json` with `cwd` set to that side's checkout. Pass `DATABASE_URL` (the copy), `GATE_CRAWL_ID` and `ARIADNE_HEAP_MB=384` in the environment. Write stdout and stderr to `<out>/run-<n>-<side>.log`. A non-zero exit throws, naming the run and the log.
3. From the branch checkout, run `scripts/gate-derived.ts --export` and `scripts/gate-judgement.ts --export` against the copy into `<out>`.
4. Drop the copy, but only names this process created. Drop in a `finally`. A failed drop is reported and fails the script, never swallowed.

After the last run:
- Compare every export against run 1 (main) with `compareDerivedFiles` and `compareJudgementFiles`.
- Read `durationsMs.rules`, and `durationsMs.derivedWait` where present (`null` on main), from each JSON.
- Print a table and write `<out>/summary.json`.
- Exit 1 when `firstJudgementVerdict` has any failure.
- Refuse a `--template` or a copy name that does not start with `ariadne_gate`.

Create `scripts/gate-derive-checks.ts` first, holding only the four constants from Global Constraints, each with a one-line doc comment. Task 4 adds its function. This script imports `GATE_FIRST_JUDGEMENT_SAVING_MS` (50 000) and `GATE_DERIVED_WAIT_MS` (5 000) from it.

- [ ] **Step 5: Add `--stop-before-rules` to `scripts/gate-rules.ts`**

- The flag sets `isGate` false.
- The header prints "STOP BEFORE RULES — NOT the gate (the crawl is kept unjudged for template copies)".
- After the crawl and render phases, and before `— rules phase —`, the script prints the crawl id and returns 0.
- `crawlId` is added to the `--json-out` object on every run.
- The flag refuses `GATE_CRAWL_ID`, because there is nothing to stop before. Throw a `RangeError` like the existing `--exclude` check.

- [ ] **Step 6: Run the tests and typecheck**

Run: `npx vitest run test/scripts && npx tsc --noEmit`
Expected: PASS, and tsc exit 0.

- [ ] **Step 7: Commit**

```bash
git add scripts/gate-judgement.ts scripts/gate-first-judgement.ts scripts/gate-derive-checks.ts scripts/gate-rules.ts test/scripts/gate-judgement.test.ts test/scripts/gate-first-judgement.test.ts
git commit -m "feat(gate): first-judgement comparison on template copies, judgement export/compare, --stop-before-rules (29e)"
```

---

### Task 2: Baseline on main (controller runs this; no code)

This re-measures main and checks the procedure itself before the runner changes. At this point the branch differs from main only by tooling, so it is an A/A run: both sides must produce identical output and similar times.

- [ ] **Step 1: Prepare the databases and the main checkout**
  - `createdb` `ariadne_gate29e_base` through `psql` on port 5440. Then run `DATABASE_URL=…/ariadne_gate29e_base npm run db:migrate`.
  - Run `git worktree add --detach <scratchpad>/main-b27996d b27996d`, then `npm ci` in that worktree.
- [ ] **Step 2: Make the unjudged base crawl**

Run: `ARIADNE_HEAP_MB=384 DATABASE_URL=…/ariadne_gate29e_base node --max-old-space-size=384 --import tsx scripts/gate-rules.ts --stop-before-rules --json-out <scratchpad>/29e-base.json`

Expected: exit 0, and the JSON carries `crawlId`.

- [ ] **Step 3: Run the A/A comparison**

Run: `DATABASE_URL=…/ariadne_gate29e_base npx tsx scripts/gate-first-judgement.ts --template ariadne_gate29e_base --crawl <id> --main <scratchpad>/main-b27996d --branch . --out <scratchpad>/29e-aa --runs 2`

Expected:
- All exports are identical.
- The saving check FAILS, which is correct for A/A.
- Record from the logs each run's wall total and phase split (page, derivations, query, metric), and each derivation's time.
- These are the "re-measured on main" figures. They go into the gate doc in Task 5.

- [ ] **Step 4: Ledger the figures**

If a side's times differ by more than 10 % between its own two runs, note it as procedure noise in the ledger and carry on. Clause 4 judges means.

---

### Task 3: The runner — a declared need, a background chain, one wait

**Files:**
- Modify:
  - `src/rules/registry/types.ts`: `RuleMeta.readsLinkDerivations`.
  - `src/rules/registry/registry.ts`: `defineRule` validation, and the ruleset changelog comment (no version bump).
  - `src/rules/query/link-graph.ts`: flag `structure.deep-page`.
  - `src/rules/query/link-hygiene.ts`: flag `links.high-outlinks` and `links.anchors-generic-only`.
  - `src/rules/run.ts`: the chain, the seams, the wait, the error combining, `ANALYZE` placement and `derivedWaitMs`.
  - `src/api/mcp.ts` (around line 887): the `crawl_rules` description names `derivedWaitMs`.
  - `docs/talos-surface.md`: one additive line under the `crawl_rules` summary.
  - `test/api/mcp.test.ts:1445`: the summary key list gains `derivedWaitMs`.
- Create:
  - `test/rules/link-derivations.test.ts`: declarations and source scan.
  - `test/rules/run-chain.test.ts`: chain behaviour against the DB.
- Modify: `test/rules/run.test.ts`, the ANALYZE test at around line 580.

**Interfaces:**
- Produces:
  - `RuleMeta.readsLinkDerivations?: true`. It is allowed only on `kind: "query"`. `defineRule` refuses any value other than `true`, and refuses it on page rules ("a page rule runs before the chain finishes") and on metric rules ("the metric phase always runs after the chain").
  - `export type Derivation = (db: Db, crawlId: string) => Promise<Record<string, number>>;`, the existing type, now exported from `src/rules/run.ts`.
  - `export const BACKGROUND_CHAIN: readonly Derivation[] = [deriveClickDepth, deriveLinkCounts, deriveLinkScore];`
  - `export const LINK_DERIVED_COLUMNS = ["click_depth", "inlinks_internal", "outlinks_internal", "outlinks_external", "link_score", "link_score_raw"] as const;`
  - `export interface RunSeams` (tests only):
    - `chain?: readonly Derivation[]` replaces `BACKGROUND_CHAIN`.
    - `holdChain?: Promise<void>` is awaited before the chain's first derivation.
    - `atWait?: () => Promise<void>` is awaited when the run reaches the wait point, before it looks at the chain.
  - `runRules(db, crawlId, registry, opts?: RunOptions, seams?: RunSeams): Promise<RunSummary>`. Existing callers are unchanged.
  - `RunSummary.derivedWaitMs: number`

- [ ] **Step 1: Write the failing tests**

`test/rules/link-derivations.test.ts`:
- `exactly the three link rules declare readsLinkDerivations`: the set of `buildRegistry()` query rules with the flag equals `{"structure.deep-page", "links.high-outlinks", "links.anchors-generic-only"}`.
- `no page-rule source and no shared helper reads a link-derived column`:
  - Scan `src/rules/page/**/*.ts` and `src/rules/helpers.ts`, with comments stripped by the TypeScript scanner (`ts.createScanner`, skipping comment trivia).
  - Look for each `LINK_DERIVED_COLUMNS` name in snake_case and camelCase.
  - Expect zero hits, and name the file and identifier on failure.
- `only link-graph.ts and link-hygiene.ts among the query sources read a link-derived column`: the same scan over `src/rules/query/**/*.ts`. The set of files with hits equals those two. A new reader in another file fails the test until it is declared and the expected set is updated.
- `defineRule refuses readsLinkDerivations on a page rule and on a metric rule, and any value but true`

`test/rules/run-chain.test.ts`. Build the crawl helpers like `test/rules/run.test.ts`'s `newCrawl` and `mkRow`. The fixture is one spider crawl:
- a link chain `seed → d1 → … → d7`, so `structure.deep-page` fires (DEEP_DEPTH 5);
- one page with 11 distinct external link targets, so `links.high-outlinks` fires (external threshold 10);
- one page with 3 inlinks from distinct pages, all with anchor `"click here"`, so `links.anchors-generic-only` fires (GENERIC_ANCHOR_MIN_INLINKS 3).

Each test asserts on that fixture first that each of the three rules produced at least one finding, and that `structure.click-depth-distribution` and the link-score metric wrote rows. This guard keeps the equivalence test sensitive.

- `the judgement with the chain held until the wait equals the judgement on current derived values`:
  1. Run `runRules` once, which populates the columns. Snapshot findings (`rule_id, pageUrl, severity, dedupe_key, details::text`, sorted), metrics, and the six derived columns.
  2. Run again with the columns intact, with `holdChain` released by `atWait`. Snapshot A.
  3. Set the six columns to null for the crawl. Run with `holdChain` released by `atWait`. Snapshot B.
  4. Expect A to deep-equal B, and both to deep-equal the first snapshot.
  5. Expect run B's `derivedWaitMs > 0`.

  Why this works: in B, any undeclared rule that read a derived column would read null, and its findings would change, or it would throw "has not run".
- `derivedWaitMs is 0 when the chain finished before the wait`: use `seams.chain = [...BACKGROUND_CHAIN, marker]`, where `marker` resolves a promise and returns `{}`. Use `atWait` to await that promise. Expect `derivedWaitMs === 0`.
- `derivedMs names all six derivations`: the key set equals the six function names. This is Review Focus 4.
- `a chain derivation that throws aborts the run, naming it`: `seams.chain = [async () => { throw new Error("kaput") }]` with a function named `deriveBoom`. Expect rejection with message `derivation 'deriveBoom' threw` and `cause.message === "kaput"`, and `rules_run_at` null.
- `a chain failure surfaces at the wait, after the independent rules' findings are flushed`:
  - The chain throws immediately.
  - Expect the rejection to name the derivation.
  - Expect `issues` rows to exist for at least one independent query rule of the fixture, for example `links.orphan` or any rule that fires on it.
  - Expect no rows from the three deferred rules.
  - Expect `rules_run_at` null. This is Review Focus 3.
- `a foreground rule that throws while the chain runs does not settle until the chain does`:
  - Use a registry built with `buildRegistry()` plus one synthetic query rule that throws `"fg boom"`. Use `syntheticTriage` as in `run.test.ts`.
  - The chain is a derivation that awaits a test-held promise.
  - After the throw has happened, signalled by the rule itself, expect the `runRules` promise still unsettled after 200 ms. Use a `settled` flag.
  - Release the chain, then expect rejection with message `rule '<id>' threw`.
- `a foreground throw and a chain throw are both named in the first message line`: same as above, but the released chain throws `"kaput"`. Expect `message.split("\n")[0]` to equal `` `rule '<id>' threw: fg boom — and derivation 'deriveBoom' threw: kaput` ``. Expect `cause` to be an `AggregateError` with both errors.
- `waits for the chain on a list crawl where no deferred rule runs`: a list crawl (see `test/rules/list-mode.test.ts` for building one) with `holdChain` released by `atWait`. Expect the run to resolve only after the release, with `derivedWaitMs > 0`. Expect `click_depth` written by the chain. This is Review Focus 1.
- `two concurrent runs over two crawls each equal their solo judgement`: two fixture crawls. Run each solo and snapshot it. Re-run both with `Promise.all` and compare. This is Review Focus 2.
- `a crawl with no links judges the same with the chain in the background`: one seed page, no links. Snapshot after a plain run, then after a run with `holdChain` released by `atWait`. Expect equal snapshots. This is Review Focus 5.

`test/rules/run.test.ts`, the ANALYZE test: change it to expect three statements.
- `pages` twice: at the top, and as the third statement, which is exactly `["pages"]`.
- `url_params`, `structured_data` and `hreflang` twice: at the top and in the second statement.
- The second statement no longer names `pages`.
- Update the test's comments to say why.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run test/rules/link-derivations.test.ts test/rules/run-chain.test.ts test/rules/run.test.ts`
Expected: FAIL. The flag, the seams and `derivedWaitMs` do not exist, and the ANALYZE count is 2.

- [ ] **Step 3: Add the flag**

- `types.ts`: add `readsLinkDerivations?: true`, with a doc comment saying what it means and that the runner orders by it.
- `registry.ts`: add the validation from Interfaces.
- Flag the three rules.
- Add a changelog line in `registry.ts`'s ruleset comment block saying 29e adds the flag with no output change, so the version stays 0.29.0.

- [ ] **Step 4: Rewrite the run's middle in `src/rules/run.ts`**

The order after the issues-delete transaction:
1. Start the chain. It is an async IIFE that:
   - awaits `seams.holdChain`;
   - runs each `(seams.chain ?? BACKGROUND_CHAIN)` derivation in order, writing `summary.derived` and `summary.derivedMs` exactly as the foreground loop does;
   - resolves `{ failed: null }`, or `{ failed: new Error(\`derivation '${name}' threw\`, { cause }) }` on the first throw.

   It never rejects, and it sets a `chainSettled` flag in a `finally`.
2. In `try { … } catch (fg) { … }`, run as today:
   - the page pass;
   - `flush`;
   - the foreground derivations (the three that stay);
   - `ANALYZE url_params, structured_data, hreflang`;
   - the independent query rules in registry order, those without the flag and not skipped.
3. Wait point:
   - `await seams.atWait?.()`.
   - If `chainSettled`, set `derivedWaitMs = 0`. Otherwise time the `await chain` with `performance.now()`.
   - If the chain failed, `await flush()`, then throw its error.
4. `ANALYZE pages`.
5. Run the deferred query rules in registry order, then the metric phase and the stamp, as today.
6. In the catch:
   - `const outcome = await chain`.
   - If `outcome.failed` is set and the error is not that same chain error (a chain error thrown at the wait passes through the catch), throw the combined error from Global Constraints.
   - Otherwise rethrow `fg` unchanged.

Rewrite the doc comments that this changes:
- the `derivations` list comment;
- the ANALYZE comments, including why `pages` moved to after the wait;
- `runRules`'s header, which now says the run never settles while the chain runs;
- the `RunSummary` docs for `derivedMs` (measured while other work runs, key order not meaningful) and `derivedWaitMs`.

- [ ] **Step 5: Update the surfaces**

- `src/api/mcp.ts`: the description lists `derivedWaitMs` and says it is the milliseconds the run waited for the background link derivations, 0 when they had finished.
- `docs/talos-surface.md`: add one line saying the summary gains `derivedWaitMs` (additive).
- `test/api/mcp.test.ts`: add the key to the expected list.

- [ ] **Step 6: Check how findings are ordered on the surfaces**

For every read of `issues` in `src/api/*.ts` that returns rows to a caller (`grep -n "from issues\|from(issues)" src/api`), confirm that the statement has an `order by` on stable keys. Do not change any statement.

List them in the report file, one line each with `file:line`, ordered yes/no and the keys. A read with no `order by` is reported as a concern. It is not fixed in this task.

- [ ] **Step 7: Run the tests, the full suite and typecheck**

Run: `npx vitest run test/rules test/api/mcp.test.ts && npx tsc --noEmit && npm test`
Expected: all pass, and tsc exit 0.

`npm test` can exit 1 on a fully green run, because of the known leftover-process check from 29d §8. If it does, report the summary line ("Tests N passed") together with the exit code. Do not treat it as green without that line.

- [ ] **Step 8: Commit**

```bash
git add src/rules src/api/mcp.ts docs/talos-surface.md test/rules test/api/mcp.test.ts
git commit -m "feat(rules): link derivations run as a background chain; deferred link rules wait once (29e)"
```

---

### Task 4: The gate script reports the wait and gates it

**Files:**
- Modify: `scripts/gate-derive-checks.ts`, created in Task 1.
- Modify: `scripts/gate-rules.ts`, around lines 117–130, 842–856, 1384–1460, 1572–1581 and 1602–1625.
- Test: `test/scripts/gate-derive-checks.test.ts`

**Interfaces:**
- Consumes: `RunSummary.derivedWaitMs` and `derivedMs` from Task 3. The constants come from Task 1.
- Produces: `deriveChecks(input: { isGate: boolean; derivedMs: Record<string, number>; derivedWaitMs: number }): { linkDeriveMs: number; clickDepthMs: number; failures: string[]; warnings: string[] }`. A missing timed key is a failure naming the keys present. This moves today's `unreported` check here.

- [ ] **Step 1: Write the failing tests**

`test/scripts/gate-derive-checks.test.ts`:
- On the gate, a wait of 5 000 ms passes and 5 001 ms fails, naming both numbers.
- On the gate, a link derive of 60 001 ms and a click depth of 30 001 ms produce two warnings and no failure.
- Off the gate (`isGate: false`), neither the wait nor the budgets produce a failure or a warning.
- A `derivedMs` missing `deriveLinkScore` fails, naming the missing key and the keys present.
- `linkDeriveMs` equals counts plus score, rounded.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run test/scripts/gate-derive-checks.test.ts`
Expected: FAIL, because `deriveChecks` is not defined.

- [ ] **Step 3: Implement `deriveChecks` and wire it into `gate-rules.ts`**

- Remove the two local budget constants and import them.
- Set `durationsMs.derivedWait = run.derivedWaitMs`, rounded. The key is null until the rules phase.
- Rename the phase line "derivations" to "foreground derivations".
- Add the line `  wait for link chain` with `seconds(run.derivedWaitMs)` under the query rules line. Its comment says the wait is inside the query phase's span.
- Keep the per-derivation lines. Change the "link derive" and "click depth" lines to say "warn above" instead of "limit".
- Push `failures` into the existing `failures` array. Print each warning as `WARN: …`, and add `warnings: string[]` to the `--json-out` object.

- [ ] **Step 4: Run the tests and typecheck**

Run: `npx vitest run test/scripts && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Smoke-run the script on a small crawl**

Run: `ARIADNE_HEAP_MB=384 GATE_PAGES=2000 node --max-old-space-size=384 --import tsx scripts/gate-rules.ts --json-out <scratchpad>/29e-smoke.json`

Use the env var the script already reads for the page count; check `pageTarget()`. Run it against a gate database (`DATABASE_URL=…/ariadne_gate29e_base` is fine).

Expected:
- "run passed — NOT the gate".
- The JSON has `durationsMs.derivedWait` as a number, plus `warnings` and `crawlId`.

- [ ] **Step 6: Commit**

```bash
git add scripts/gate-derive-checks.ts scripts/gate-rules.ts test/scripts/gate-derive-checks.test.ts
git commit -m "feat(gate): derivedWait recorded and gated at 5 s; link/click-depth budgets become warnings (29e)"
```

---

### Task 5: The gate (controller runs this) and the gate record

- [ ] **Step 1: Clause 1.** Run `npx tsc --noEmit` and `npm test` on the branch head. Record the counts.
- [ ] **Step 2: Clause 3, the 50k gate.**
  - Create `ariadne_gate29e` and migrate it.
  - Run `ARIADNE_HEAP_MB=384 DATABASE_URL=…/ariadne_gate29e node --max-old-space-size=384 --import tsx scripts/gate-rules.ts --json-out <scratchpad>/29e-gate.json`.
  - Expected: GATE PASSED, peak ≤ 306.4 MB (and ≤ 512 MB), and `derivedWait` ≤ 5 000 ms.
  - Record each derivation's time beside 29d's: click depth 18.4/18.8 s, link derive 58.0/54.9 s.
- [ ] **Step 3: Clauses 4 and 5.**
  - Re-run Task 2 Step 3's command with `--out <scratchpad>/29e-ab`, using the same base crawl.
  - Expected:
    - exit 0;
    - branch mean ≤ main mean − 50 000 ms;
    - all derived and judgement exports identical to run 1;
    - each branch run's wait ≤ 5 000 ms.
  - If the saving clause fails, stop and report the phase split to the owner. Do not retune the clause.
- [ ] **Step 4: Write `docs/gates/phase-29e.md`**
  - Follow `docs/gates/phase-29d.md`'s shape.
  - Clauses with their numbers.
  - The Task 2 A/A baseline: main's re-measured phase split, and the noise.
  - The Task 3 test titles per clause-2 bullet.
  - The ordering audit from Task 3 Step 6.
  - §Open items:
    - `cause` walking in the job row (`src/worker/jobs.ts`) and the API log;
    - any unordered issues read found in Step 6;
    - the items carried from 29d §8.
- [ ] **Step 5: Update the docs that track phases**
  - `CLAUDE.md`: "Phases 0–29e are shipped".
  - `docs/crawl-audit-build-plan.md`: if it lists 29-series phases, add 29e in the same style.
- [ ] **Step 6: Commit and update the serena `roadmap` memory**

```bash
git add docs/gates/phase-29e.md CLAUDE.md docs/crawl-audit-build-plan.md
git commit -m "docs(gates): Phase 29e gate record; Phases 0–29e shipped (29e)"
```

- [ ] **Step 7: Keep the gate databases**

Keep `ariadne_gate29e` and `ariadne_gate29e_base`, and the `<scratchpad>/main-b27996d` worktree, until the owner says to drop them. Ask in the PR hand-off.

---

### Task 6: The chain's closing vacuum and the 40 s bar (owner rulings, 2026-11-29)

Added after the first gate attempt; see the design's "Owner rulings at the gate". Clauses 3–5 of
Task 5 are re-run after this task.

**Files:**
- Modify: `src/rules/run.ts` (the chain's last step, the post-wait ANALYZE, comments, `RunSummary.derivedMs` doc)
- Modify: `scripts/gate-derive-checks.ts` (`GATE_FIRST_JUDGEMENT_SAVING_MS`)
- Modify: `test/rules/run-chain.test.ts`, `test/rules/run.test.ts` (ANALYZE test), `test/scripts/gate-first-judgement.test.ts`
- Modify: any surface that says the summary's `derivedMs` has exactly six keys (`src/api/mcp.ts`, `docs/talos-surface.md`, `skills/ariadne-crawl/SKILL.md`) — only if it says so

**Interfaces:**
- Produces: `export async function vacuumPages(db: Db, _crawlId: string): Promise<Record<string, number>>` in `src/rules/run.ts`, which runs `VACUUM (ANALYZE, PARALLEL 0) pages` through `db.execute` (never inside a transaction) and returns `{}`. `BACKGROUND_CHAIN` becomes `[deriveClickDepth, deriveLinkCounts, deriveLinkScore, vacuumPages]`, so the vacuum inherits the chain's timing (`derivedMs.vacuumPages`) and its failure handling (`derivation 'vacuumPages' threw`).
- `GATE_FIRST_JUDGEMENT_SAVING_MS = 40_000`.

- [ ] **Step 1: Write the failing tests**
  - `run-chain.test.ts`: `the chain ends with VACUUM (ANALYZE, PARALLEL 0) pages, after the last derivation` — a recording `Db` proxy (the ANALYZE test's pattern) captures `execute` texts; the vacuum statement appears exactly once, and after the last `deriveLinkScore` write. Rename `derivedMs names all six derivations` to `derivedMs names all six derivations and the chain's vacuum` and expect seven keys.
  - `run.test.ts` ANALYZE test: two ANALYZE statements again (top-of-run, and `url_params, structured_data, hreflang`); `pages` is covered by the top-of-run ANALYZE and by exactly one `VACUUM (ANALYZE, PARALLEL 0) pages`; no `ANALYZE pages` after the wait. Comments say why.
  - `gate-first-judgement.test.ts`: the boundary moves to 40 000 ms passes / 39 999 ms fails.
- [ ] **Step 2: Run them and see them fail** — `npx vitest run test/rules/run-chain.test.ts test/rules/run.test.ts test/scripts/gate-first-judgement.test.ts`
- [ ] **Step 3: Implement** — `vacuumPages`, appended to `BACKGROUND_CHAIN`; remove the post-wait `ANALYZE pages`; the constant. Comments: why the vacuum (the near-duplicate timing risk, measured), why `PARALLEL 0` (dev container shared memory), why it lives in the chain (hidden, and it must follow the last write), the lock it takes (`ShareUpdateExclusiveLock` on `pages`: a concurrent run's `ANALYZE`/`VACUUM` of `pages` waits, no cycle), and that the vacuum is not a derivation but rides the chain's machinery on purpose.
- [ ] **Step 4: Verify** — the focused tests, `npx tsc --noEmit`, `npm test` once.
- [ ] **Step 5: Commit** — `feat(rules): the background chain ends with VACUUM (ANALYZE, PARALLEL 0) pages; first-judgement bar 40 s (29e, owner rulings)`
