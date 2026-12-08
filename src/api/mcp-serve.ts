/**
 * `npm run mcp:serve` — the MCP surface on stdio, configured from the
 * environment.
 *
 * STDOUT BELONGS TO THE PROTOCOL. Every JSON-RPC frame the client reads is
 * written there, so nothing in this process may print to it: a single stray
 * `console.log` corrupts the stream and the client sees a parse error instead of
 * a tool result. All diagnostics — this file's, the service's, the crawl loop's
 * — go to stderr, which is where the service's default log already writes.
 *
 * The token this file does NOT read is the point of the file. `loadMcpConfig`
 * requires a database URL and a tenant (`ARIADNE_TENANT`, no default), reads the
 * crawl allowlist, and asks for no bearer token, because an stdio client is the process that started this one: process
 * trust, not token trust (see `src/api/mcp.ts`'s header). The allowlist is read
 * all the same — process trust says who may ask, never which hosts may be
 * crawled.
 *
 * `crawlDefaults` is deliberately not settable from the environment here for the
 * same reason `serve.ts` refuses it: the field an env var would eventually be
 * asked to carry is `allowPrivate`.
 *
 * Optional: `ARIADNE_DB_POOL_MAX` (the main database pool size, default 14; the
 * process opens up to one more connection for its heartbeat).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { closeDb, createDb, type Db } from "../db/client.js";
import { assertCanMaintain } from "../db/maintenance.js";
import { parseApiMaxRuns, parseDbPoolMax, parseTenantMaxApiRuns } from "../db/pool-budget.js";
import { describeError, detailOf } from "../errors.js";
import { parseCredentialKeys, parseCredentialRetentionDays } from "../crawl/credential-vault.js";
import { assertHeapCap } from "../runtime/heap-cap.js";
import { loadMcpConfig } from "./config.js";
import { createMcpServer } from "./mcp.js";

// First (29d): a process not running under its configured V8 heap cap is a boot
// error naming the flag. It throws to stderr; stdout stays the protocol's.
//
// THE WHOLE BOOT IS ONE TRY (29f): any refusal is one stderr line,
// `ariadne mcp: cannot start — <message>`, and exit 1.
let db: Db | undefined;
let heapCapMb: number;
let config: ReturnType<typeof loadMcpConfig>;
let mcp: ReturnType<typeof createMcpServer>;
try {
  heapCapMb = assertHeapCap();
  config = loadMcpConfig();
  // Before anything is constructed: a missing or malformed key is a boot error
  // naming the variable, never a server that cannot store credentials (28b).
  const credentialKeys = parseCredentialKeys(process.env);
  const credentialRetentionDays = parseCredentialRetentionDays(process.env);
  const poolMax = parseDbPoolMax(process.env["ARIADNE_DB_POOL_MAX"]);
  // The synchronous-run caps (29f G2): per process and per tenant.
  const maxApiRuns = parseApiMaxRuns(process.env["ARIADNE_API_MAX_RUNS"]);
  const maxApiRunsPerTenant = parseTenantMaxApiRuns(process.env["ARIADNE_TENANT_MAX_API_RUNS"]);
  db = createDb(config.databaseUrl, { poolMax });
  // No pool gauges here: stdio MCP serves no /metrics, so nothing would read them.
  // PG16 skips a table the role may not VACUUM/ANALYZE with a WARNING: refuse
  // to start under such a role rather than run on stale statistics (29f G1).
  await assertCanMaintain(db);
  mcp = createMcpServer({
    db,
    config: {
      tenant: config.tenant,
      allowedDomains: config.allowedDomains,
      credentialKeys,
      credentialRetentionDays,
      maxApiRuns,
      maxApiRunsPerTenant,
      // Undefined means each field's own default — `exports/` and `renders/`; see
      // `ServiceConfig`.
      ...(config.exportDir === undefined ? {} : { exportDir: config.exportDir }),
      ...(config.renderDir === undefined ? {} : { renderDir: config.renderDir }),
    },
  });
  await mcp.connect(new StdioServerTransport());
} catch (error) {
  console.error(`ariadne mcp: cannot start — ${describeError(error, { clipLinks: false })}`);
  if (db !== undefined) await closeDb(db);
  process.exit(1);
}

console.error(
  `ariadne mcp: serving on stdio for tenant ${config.tenant} — ` +
    `${config.allowedDomains.length} allowed domain(s), heap cap ${heapCapMb} MB`,
);
// Stderr, like everything else here: stdout belongs to the protocol. An
// operator needs to know where `crawl_render` leaves its documents.
console.error(
  `ariadne mcp: rendered documents -> ${config.renderDir ?? "renders/ (default; set ARIADNE_RENDER_DIR to move it)"}`,
);
console.error(
  `ariadne mcp: crawl exports -> ${config.exportDir ?? "exports/ (default; set ARIADNE_EXPORT_DIR to move it)"}`,
);
if (config.allowedDomains.length === 0) {
  console.error(
    "ariadne mcp: the crawl allowlist is EMPTY — crawl_start will refuse every host " +
      "(set ARIADNE_ALLOWED_DOMAINS). The query tools are unaffected.",
  );
}

// Narrowed: the catch above exited, so the database is open from here on.
const openDb: Db = db;
let shuttingDown = false;

/**
 * Close once, whatever asked: a signal, or the client hanging up.
 *
 * The crawl in flight is aborted rather than killed — the loop's graceful path
 * leaves the run `paused` (reason `shutdown`) with its frontier intact, so a
 * restart resumes it.
 */
function shutdown(why: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`ariadne mcp: ${why} — closing (a running crawl is paused (shutdown), not killed)`);
  mcp
    .close()
    .then(() => closeDb(openDb))
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      console.error(`ariadne mcp: shutdown failed — ${detailOf(error)}`);
      process.exit(1);
    });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => shutdown(signal));
}

/**
 * THE CLIENT HANGING UP IS A SHUTDOWN, and nothing else says so.
 *
 * On stdio the client's death arrives as EOF on our standard input and as
 * nothing else at all: no signal is sent to a child whose parent simply exits,
 * and the SDK's stdio transport does not subscribe to the stream's end. Without
 * this, a dropped pipe leaves this process alive holding the connection pool —
 * and, worse, still fetching a real site on behalf of a client that is gone,
 * which is a crawl nobody can stop and nobody is reading (rule 9).
 *
 * Both events are handled because they are not the same one: `end` fires when
 * the readable side is exhausted, `close` when the descriptor goes — a pipe that
 * is destroyed rather than ended can give the second without the first. The
 * guard inside `shutdown` makes the overlap harmless.
 */
process.stdin.on("end", () => shutdown("stdin closed (the client hung up)"));
process.stdin.on("close", () => shutdown("stdin closed (the client hung up)"));
