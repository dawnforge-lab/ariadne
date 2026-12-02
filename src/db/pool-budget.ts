/**
 * The database connection budget (Phase 29f G2). Parsers only here: how many
 * connections one process may hold on the main pool, and how many synchronous
 * judgement or render passes may hold them at once — per API process and per
 * tenant.
 */

/** `ARIADNE_DB_POOL_MAX` when it is not set. */
export const DEFAULT_DB_POOL_MAX = 10;

/** `ARIADNE_API_MAX_RUNS` when it is not set. */
export const DEFAULT_API_MAX_RUNS = 3;

/** `ARIADNE_TENANT_MAX_API_RUNS` when it is not set. */
export const DEFAULT_TENANT_MAX_API_RUNS = 1;

/**
 * `ARIADNE_DB_POOL_MAX`: the size of a process's main connection pool. Unset is
 * the default, 10; anything set must be a positive whole number written plainly
 * (`4`, not `04`, ` 4` or `4e0`), or it is refused naming the variable — never
 * read as the default.
 */
export function parseDbPoolMax(raw: string | undefined): number {
  return parsePositive("ARIADNE_DB_POOL_MAX", raw, DEFAULT_DB_POOL_MAX);
}

/**
 * `ARIADNE_API_MAX_RUNS`: how many synchronous `crawl_rules` / `crawl_render`
 * passes one API (or stdio MCP) process runs at once; one more is refused
 * `SERVER_BUSY` (503). Unset is the default, 3; anything else as
 * `parseDbPoolMax` reads it, refused naming the variable.
 */
export function parseApiMaxRuns(raw: string | undefined): number {
  return parsePositive("ARIADNE_API_MAX_RUNS", raw, DEFAULT_API_MAX_RUNS);
}

/**
 * `ARIADNE_TENANT_MAX_API_RUNS`: how many synchronous `crawl_rules` /
 * `crawl_render` passes one tenant may have running at once across every API
 * process over the database; one more is refused `TENANT_BUSY` (429). Unset is
 * the default, 1; anything else as `parseDbPoolMax` reads it, refused naming
 * the variable.
 */
export function parseTenantMaxApiRuns(raw: string | undefined): number {
  return parsePositive("ARIADNE_TENANT_MAX_API_RUNS", raw, DEFAULT_TENANT_MAX_API_RUNS);
}

/** Unset: `documentedDefault`. Set: a plain positive whole number, or a refusal naming `name`. */
function parsePositive(name: string, raw: string | undefined, documentedDefault: number): number {
  if (raw === undefined) return documentedDefault;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive whole number, got ${JSON.stringify(raw.slice(0, 40))}`);
  }
  return value;
}
