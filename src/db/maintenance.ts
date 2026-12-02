/**
 * Can this database role VACUUM and ANALYZE the tables the rule engine maintains?
 *
 * WHY THIS IS A BOOT CHECK (29f G1). On Postgres 16, `VACUUM` and `ANALYZE` on a
 * table the role may not maintain do not fail: they print a WARNING ("skipping
 * ... --- only table or database owner can vacuum it") and carry on. A run under
 * such a role would plan every rule query on stale statistics, and the
 * judgement's own closing `VACUUM (ANALYZE) pages` would silently do nothing.
 * So the API, the worker and the MCP server refuse to start under such a role,
 * and the judgement's VACUUM re-checks before it runs.
 *
 * THE RULE (PG16; `MAINTAIN` is PG17 and is not used): a table may be maintained
 * by a superuser, by a member of the table owner's role, or by a member of the
 * database owner's role.
 */
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

/** Every table the rule engine VACUUMs or ANALYZEs. `src/rules/run.ts` names tables only from here. */
export const MAINTAINED_TABLES = [
  "pages",
  "links",
  "sitemap_urls",
  "url_params",
  "hreflang",
  "issues",
  "structured_data",
  "sitemap_hreflang",
  "render_a11y",
] as const;

export type MaintainedTable = (typeof MAINTAINED_TABLES)[number];

export interface MaintenanceBlocker {
  table: string;
  /** The table's owner; `null` means the table does not exist in `current_schema()`. */
  owner: string | null;
}

/** Every table the current role may not VACUUM/ANALYZE, in the order asked. */
export async function maintenanceBlockers(
  db: Db,
  tables: readonly MaintainedTable[] = MAINTAINED_TABLES,
): Promise<MaintenanceBlocker[]> {
  const names = sql.join(
    tables.map((t) => sql`${t}`),
    sql`, `,
  );
  const result = await db.execute<{ table: string; owner: string | null }>(sql`
    SELECT t.name AS "table", o.rolname AS "owner"
    FROM unnest(ARRAY[${names}]::text[]) WITH ORDINALITY AS t(name, ord)
    LEFT JOIN pg_namespace n ON n.nspname = current_schema()
    LEFT JOIN pg_class c
      ON c.relnamespace = n.oid AND c.relname = t.name AND c.relkind IN ('r', 'p')
    LEFT JOIN pg_roles o ON o.oid = c.relowner
    WHERE c.oid IS NULL
       OR NOT (
         (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
         OR pg_has_role(current_user, c.relowner, 'USAGE')
         OR pg_has_role(
              current_user,
              (SELECT datdba FROM pg_database WHERE datname = current_database()),
              'USAGE')
       )
    ORDER BY t.ord
  `);
  return result.rows.map((row) => ({ table: row.table, owner: row.owner }));
}

/** Throws, naming the role and each blocked table, unless the role may maintain every one. */
export async function assertCanMaintain(
  db: Db,
  tables: readonly MaintainedTable[] = MAINTAINED_TABLES,
): Promise<void> {
  const blockers = await maintenanceBlockers(db, tables);
  if (blockers.length === 0) return;
  const who = await db.execute<{ role: string }>(sql`SELECT current_user AS role`);
  const role = who.rows[0]?.role;
  if (role === undefined) throw new Error("current_user returned no row");
  const named = blockers
    .map((b) => (b.owner === null ? `${b.table} (missing — run npm run db:migrate)` : `${b.table} (owner ${b.owner})`))
    .join(", ");
  throw new Error(`role '${role}' cannot VACUUM/ANALYZE: ${named}`);
}
