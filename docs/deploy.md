# Deploying Ariadne

One image, three commands. `docker-entrypoint.sh` (installed as `ariadne`) picks the role:

| Command | Runs | Port |
|---|---|---|
| `api` (default) | `node --max-old-space-size="$ARIADNE_HEAP_MB" --import tsx src/api/serve.ts` | `ARIADNE_API_PORT` (8787) |
| `worker` | `node --max-old-space-size="$ARIADNE_HEAP_MB" --import tsx src/worker/serve.ts` | `ARIADNE_WORKER_HTTP_PORT` (required) |
| `migrate` | `node --max-old-space-size="$ARIADNE_HEAP_MB" --import tsx src/db/migrate.ts` (one-shot) | none |

Every command needs `ARIADNE_HEAP_MB` (see Heap cap below); an unset or malformed value exits 64 before node starts. Any other command exits 64. There is no build step: the image runs the TypeScript with tsx.

## The image

- `node:22-bookworm-slim`, runs as the non-root user `ariadne` (uid 10001).
- Production dependencies only (`npm ci --omit=dev`, everything pinned by the lockfile). `tsx` is a runtime dependency because with no build step it is the loader; vitest, cheerio, drizzle-kit and typescript are not in the image.
- Chromium at the locked Playwright version, with its system libraries and `fonts-liberation` (`npx playwright install --with-deps chromium`), under `/ms-playwright`.
- `HEALTHCHECK` curls `/healthz` on the worker port if `ARIADNE_WORKER_HTTP_PORT` is set, else the API port.
- Build: `docker build --build-arg ARIADNE_GIT_SHA=$(git rev-parse HEAD) -t ariadne .` (size about 1.3 GB, mostly Chromium).

## Heap cap

`ARIADNE_HEAP_MB` is the V8 old-space cap, in MB, that `node` is started with (`--max-old-space-size`). It is a plain positive whole number, required by `api`, `worker` and `mcp:serve`, and has no default in code. The launcher applies it (`docker-entrypoint.sh` for `api`, `worker` and `migrate`; the `api:serve`, `worker:serve` and `mcp:serve` npm scripts; the gate commands) and the process verifies it at boot: a node that was not started with the cap it was told refuses to start, with a message naming `--max-old-space-size=<cap>`. `docker-entrypoint.sh` itself exits 64 on an unset or malformed value before any node starts. Locally: `ARIADNE_HEAP_MB=384 npm run worker:serve`.

The image sets `ARIADNE_HEAP_MB=384` (the one place the default lives; `docker-compose.yml` requires it and `.env.compose.example` shows it). 384 leaves headroom under the 512 MB RSS contract for the young generation, code, external memory and stacks. The contract was only ever measured under an explicit cap; without one V8 lets short-lived garbage pile up to roughly 400 MB before a major GC and the 50k gate peaks above 512 MB RSS although the live set stays near 100 MB.

A worker with `ARIADNE_WORKER_CONCURRENCY` above 1 holds more live memory and needs a higher cap; the 50k gate measures one crawl. Raising the cap is a deploy decision. Exceeding it is a loud `FATAL ERROR: ... JavaScript heap out of memory` crash, never a silent slowdown.

## Environment

Common: `ARIADNE_HEAP_MB` (see Heap cap), `DATABASE_URL` (Postgres 16+), `ARIADNE_CREDENTIALS_KEY` (`<id>:<base64 of 32 bytes>`), `ARIADNE_ALLOWED_DOMAINS` (comma-separated; empty refuses every crawl), optional `ARIADNE_CREDENTIALS_KEY_PREVIOUS`, `ARIADNE_CREDENTIALS_RETENTION_DAYS`, `ARIADNE_METRICS_TOKEN` (must differ from the API token; unset means `/metrics` is 404).

Every process (API, worker, MCP): `ARIADNE_DB_POOL_MAX` (default 14), the size of its main Postgres connection pool. Beside it, each process holds a dedicated heartbeat (liveness) connection, so a saturated main pool cannot make a live process look dead, and every API and worker process also opens the scheduler's own session (see The scheduler). So an API or worker process opens up to `ARIADNE_DB_POOL_MAX` + 2 connections and a stdio MCP process up to `ARIADNE_DB_POOL_MAX` + 1: size Postgres `max_connections` for the sum. A bad value is a boot error.

**The boot pool budget (Phase 29f).** An API or worker process refuses to start when the runs it may hold at once cannot fit its main pool. Each run is counted at its cap, which holds by construction: every run is given a fixed number of main-pool connections (its *lanes*) and its statements wait their turn for one, however much work it has in flight — a crawl 4, a render pass one per render worker (4), a rules run 2. A worker job is a crawl, then its render and its rules, one after another, so it never holds more than 4. 2 clients stay free (an HTTP read and the reaper). Code in a run that holds a connection and asks for a second fails loudly (`<run>: a query asked for a second database connection while this run's same task already holds one`) instead of waiting on itself. The stdio MCP server is not checked (a plan ruling: the design names the API and the worker only):

- API: `ARIADNE_API_MAX_RUNS` × 4 + 2 ≤ `ARIADNE_DB_POOL_MAX`. The defaults fit exactly: 3 × 4 + 2 = 14.
- Worker: `ARIADNE_WORKER_CONCURRENCY` × 4 + 2 ≤ `ARIADNE_DB_POOL_MAX`. Concurrency 1 needs 6, 2 needs 10, 3 needs 14.

The refusal names both variables and the sum, e.g. `ariadne worker: cannot start — ARIADNE_WORKER_CONCURRENCY (4) × 4 clients per run + 2 reserved = 18 exceeds ARIADNE_DB_POOL_MAX (14)`.

**Upgrading to 29f:** a worker running at `ARIADNE_WORKER_CONCURRENCY` 4 or more, or an API at `ARIADNE_API_MAX_RUNS` 4 or more, no longer boots under the default pool of 14. Before rolling, set `ARIADNE_DB_POOL_MAX` to at least that setting × 4 + 2 (concurrency 4 needs 18), and size Postgres `max_connections` for the larger pools.

Each process's `/metrics` (API and worker) carries its main pool as `ariadne_db_pool_total`, `ariadne_db_pool_idle` and `ariadne_db_pool_waiting` (connections open, idle, and queries waiting for one; label `role` only). A `waiting` above 0 that does not fall back is a pool too small for the load; the stdio MCP server serves no `/metrics`.

API: `ARIADNE_API_TOKEN` (at least 16 characters), `ARIADNE_API_HOST=0.0.0.0` (the default 127.0.0.1 is unreachable from outside a container), `ARIADNE_API_PORT`, `ARIADNE_EXPORT_DIR`, `ARIADNE_RENDER_DIR`. The API runs no crawls; it accepts and answers, and runs a reaper.

API and stdio MCP: `crawl_rules` and `crawl_render` run synchronously in the process that took the call, and two caps bound them (Phase 29f). `ARIADNE_API_MAX_RUNS` (default 3) is how many such passes one process runs at once; one more is refused `SERVER_BUSY` (503) before anything is started. `ARIADNE_TENANT_MAX_API_RUNS` (default 1) is how many one tenant may have running at once across every API process over the database (a crashed process's pass does not count); one more is refused `TENANT_BUSY` (429) and nothing is written. Both refusals carry `Retry-After: 30` and `retryAfterSeconds: 30`. A pass holds up to 4 main-pool connections while it runs, so `api:serve` refuses to start unless `ARIADNE_API_MAX_RUNS` × 4 + 2 ≤ `ARIADNE_DB_POOL_MAX` (see the boot pool budget above). A bad value of either is a boot error.

Worker: `ARIADNE_WORKER_HTTP_PORT`, `ARIADNE_WORKER_CONCURRENCY` (default 1), `ARIADNE_TENANT_MAX_RUNNING`. A worker refuses to start unless `ARIADNE_WORKER_CONCURRENCY` × 4 + 2 ≤ `ARIADNE_DB_POOL_MAX` (4 clients per job at its peak, 2 reserved; see the boot pool budget above): concurrency 4 or more needs `ARIADNE_DB_POOL_MAX` raised. Scale workers by running more containers.

`ARIADNE_ALLOWED_DOMAINS` must be IDENTICAL on the API and on every worker. A worker whose list lacks a crawl's host pauses that crawl `not_allowed`, by design (Ruling R16): the allowlist is enforced where the fetching happens.

`/healthz`, `/readyz` and `/metrics` are served before auth on the API port and on each worker's port.

## The scheduler

Every `api` and `worker` process is a scheduler candidate (Phase 28c); there is no scheduler service to deploy and nothing to configure. One leads at a time:

- A candidate opens one dedicated Postgres connection, outside the pool, named `ariadne-scheduler:<instanceId>` (`application_name`), and tries `pg_try_advisory_lock(2028004002)` on it every 30 s, the first try 30 s after boot. The one holding it fires or skips the due schedules every 30 s. Count one extra connection per process for it, briefly, and one held by the leader.
- To see who leads: `select a.application_name from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.objid = 2028004002 and l.objsubid = 1;` (the key fits in `objid`, with `classid` 0).
- A leader frees the lock with its database session: another candidate leads within 30 s of the leader's process or session ending, and a slot missed meanwhile fires once. A process that dies closes its session at once. A leader cut off by the network is different: the server only notices when its own TCP keepalives go unanswered, so the scheduler's session sets them (`tcp_keepalives_idle=30`, `tcp_keepalives_interval=10`, `tcp_keepalives_count=3`) and the server ends a partitioned leader's session about a minute after its last traffic (by the server's defaults it would hold the lock for over two hours). A leader that loses its connection logs `scheduler: lost the leader lock` and waits one tick before trying again. No slot fires twice whoever leads, because a due schedule is claimed `FOR NO KEY UPDATE SKIP LOCKED`.
- A candidate whose try fails logs the holder, once per change of holder: `scheduler <instanceId>: does not lead: the leader lock is held by the session '<application_name>' (backend pid …)`. A holder whose name is not `ariadne-scheduler:…` is something other than a scheduler holding the key.
- SIGTERM stops the scheduler first (it releases the lock), then the crawls, as before.
- **The grace period must cover a render or rules link.** SIGTERM pauses a running crawl at once (`shutdown`, requeued by itself), but a schedule's render or rules link cannot be stopped part-way: the process waits it out. An orchestrator whose grace period is shorter (compose's default is 10 s; a render link over a large site takes minutes) SIGKILLs the process mid-link, and the reaper then abandons the link and records `schedule_chain_failed` `{link, reason: "the process running it stopped"}` in the crawl's and the schedule's history. That fire keeps its crawl but gets no judgement until an agent runs `crawl_rules` (or `crawl_render`, then `crawl_rules`) on it. Set the grace period (`stop_grace_period`, `terminationGracePeriodSeconds`) above the longest link you expect.
- The leader applies its OWN `ARIADNE_ALLOWED_DOMAINS` and credentials keys when it fires, which is one more reason they must be identical everywhere: a leader whose list lacks a schedule's host skips its slot `not-allowed`, and one without the key a schedule's credentials were written under skips it `credentials_unreadable`.
- **The stdio MCP server (`mcp:serve`) is never a candidate.** It lives as long as one agent session, and a leader that exits would strand what it fired. A local setup that wants schedules to fire runs `npm run worker:serve` (or `api:serve`) beside it, against the same database.
- A worker runs a schedule's render link with no documents directory: it keeps no rendered HTML (`crawl_status.renderDocuments` reads `"not kept"`). Chromium is still needed on workers for that render; the image carries it.

## Rolling a deploy

Run `migrate` first, then roll the API and the workers. Migrations are additive, so replicas still running the old code stay ready against the newer schema: `/readyz` answers 200 when the database has MORE migrations applied than the code knows (and logs one line naming the counts, once per transition; Ruling R19). It answers 503 `schema behind` only when FEWER are applied than the code knows, i.e. a new replica started before `migrate` ran, and 503 `database unreachable` when the database cannot be reached.

## Compose (local and the 28b gate)

```
cp .env.compose.example .env.compose      # then replace every REPLACE-ME; it is git-ignored
docker compose --env-file .env.compose up -d --build
```

Services: `postgres` (16, own volume, **no host port**, reachable as `postgres:5432` inside the network), `migrate` (one-shot; `api` and `worker` wait for it to exit 0), `api` (published on `127.0.0.1:${ARIADNE_API_HOST_PORT:-18787}`), `worker` (2 replicas). Never commit `.env.compose` or any real key or token.

`scripts/compose-smoke.sh` generates throwaway secrets, brings the stack up under the project name `ariadne-smoke`, checks that migrate exits 0, that `/readyz` is 200 on the API and both workers and that exactly 1 api and 2 worker instances are live, stops the workers and checks no worker instance is live and no crawl is `running`, then runs `docker compose down -v` (its own containers and volumes only). The API registers its `instances` row and starts heartbeating at boot, and marks it stopped on SIGTERM.

## Chromium sandbox

Chromium's sandbox is never disabled: the renderer launches with its defaults and `--no-sandbox` appears nowhere. Verified on Docker 29.9 with the default seccomp profile, no added capabilities, as the non-root `ariadne` user: Chromium launches with its sandbox and renders a real page through the production renderer. No `security_opt` or `cap_add` is therefore set. To re-check on any host:

```
docker run --rm --entrypoint node ariadne:local --import tsx scripts/render-launch-check.ts https://example.com/
```

If a host's runtime forbids unprivileged user namespaces (some hardened kernels, rootless setups, older seccomp profiles), the browser cannot start. The render pass then fails loudly, recording `crawls.render_launch_error`, and the render rules report it. The fix is to permit user namespaces for the container (a seccomp profile that allows `clone`/`unshare` with `CLONE_NEWUSER`, or `security_opt: ["seccomp=<that profile>"]` in compose), because the sandbox needs them to isolate renderer processes. Do not add `--no-sandbox`, and do not run the container as root to get around it.

## CI

The `docker` job in `.github/workflows/ci.yml` builds the image on every PR and pushes nothing.

`.github/workflows/gate.yml` is the 50k memory gate (hard rule 6), too long for every PR. It runs weekly (`0 3 * * 1`, Mondays 03:00 UTC), on `workflow_dispatch`, and on a pull request that changes `gate.yml` itself (GitHub dispatches only workflows already on the default branch, so that is how a change to it is exercised before it lands). Against a Postgres 16 service it migrates and runs `node --max-old-space-size="$ARIADNE_HEAP_MB" --import tsx scripts/gate-rules.ts --json-out gate.json` with `GATE_PAGES=50000` and `ARIADNE_HEAP_MB: "384"` (the cap the deployed processes run under, which the script asserts): crawl, render and rules over 50,000 fixture pages, the command the gate records name. Timeout 120 min. The job fails when the script exits non-zero, which it does on a peak RSS above 512 MB, any other recorded failure, or a `gate.json` it could not write; it writes a `::warning::` annotation, not a failure, when the crawl phase peaks above 306.4 MB (the local bound set in 29b; runner hardware differs from the dev machine), or when the run never reached the crawl phase. `gate.json` is `{node, pages, isGate, passed, failures, peaks: {crawlBytes, renderBytes, rulesBytes, overallBytes}, durationsMs: {crawl, inferPageTemplatesRescanMs, render, rules}}`; a phase the run never reached reads `null`, and `inferPageTemplatesRescanMs` times a rescan of the crawl's already-collapsed population (it excludes the retype, and the run fails if that rescan retypes anything). It is uploaded as the `gate-json` artifact on every run, pass or fail, so a slow drift shows week to week.

The scheduler gate (`scripts/gate-schedules.ts`, Phase 28c) is not in CI: it takes about fifteen minutes of wall clock (ten one-minute slots) and needs a database of its own (`ariadne_gate28c`), whose due schedules its workers fire. `docs/gates/phase-28c.md` records how it is run.
