/**
 * The database connection budget (Phase 29f G2). Parsers only here: how many
 * connections one process may hold on the main pool.
 */

/** `ARIADNE_DB_POOL_MAX` when it is not set. */
export const DEFAULT_DB_POOL_MAX = 10;

/**
 * `ARIADNE_DB_POOL_MAX`: the size of a process's main connection pool. Unset is
 * the default, 10; anything set must be a positive whole number written plainly
 * (`4`, not `04`, ` 4` or `4e0`), or it is refused naming the variable — never
 * read as the default.
 */
export function parseDbPoolMax(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DB_POOL_MAX;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`ARIADNE_DB_POOL_MAX must be a positive whole number, got ${JSON.stringify(raw.slice(0, 40))}`);
  }
  return value;
}
