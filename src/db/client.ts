import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
import { DEFAULT_DB_POOL_MAX } from "./pool-budget.js";

type Drizzle = NodePgDatabase<typeof schema>;

/**
 * `$pool`: the main pool. `$live`: a drizzle instance over its OWN size-1 pool,
 * used only by the instance heartbeat, so a saturated main pool cannot make a
 * live process look dead (29f G2). It connects lazily, on the first beat.
 */
export type Db = Drizzle & { $pool: pg.Pool; $live: Drizzle & { $pool: pg.Pool } };

export function createDb(databaseUrl: string, opts: { poolMax?: number } = {}): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: opts.poolMax ?? DEFAULT_DB_POOL_MAX });
  const livePool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  // drizzle-orm 0.45 returns `NodePgDatabase<schema> & { $client: Pool }`; we attach
  // `$pool` (the contract name the rest of the codebase uses) without an unsafe cast.
  const live = Object.assign(drizzle(livePool, { schema }), { $pool: livePool });
  return Object.assign(drizzle(pool, { schema }), { $pool: pool, $live: live });
}

/**
 * End both pools. One failing does not stop the other ending. One failure is
 * rethrown as it was; both are thrown together as an AggregateError.
 */
export async function closeDb(db: Db): Promise<void> {
  const results = await Promise.allSettled([db.$pool.end(), db.$live.$pool.end()]);
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "closeDb: both the main and the liveness pool failed to end");
  }
}
