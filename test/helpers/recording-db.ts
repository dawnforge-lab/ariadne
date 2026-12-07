/**
 * TEST ONLY: a `Db` whose main pool reports the SQL text of every statement it
 * runs — plain queries and those on a transaction's client alike — to
 * `onStatement`, before running it. An `onStatement` that throws refuses the
 * statement: the throw is what the caller's query rejects with (drizzle wraps
 * it as the `cause` of its "Failed query" error).
 *
 * Recorded at the POOL, not on the drizzle object: since 29f Task 12 a crawl, a
 * render pass and a rules run each build their own laned Db over `db.$pool`
 * (src/db/lanes.ts), so a proxy over the drizzle methods of the Db handed to
 * them no longer sees their statements. The pool is what every one of them
 * delegates to.
 */
import type pg from "pg";

import type { Db } from "../../src/db/client.js";

function textOf(config: unknown): string {
  if (typeof config === "string") return config;
  if (typeof config === "object" && config !== null && typeof (config as { text?: unknown }).text === "string") {
    return (config as { text: string }).text;
  }
  throw new TypeError(`recordingDb: a statement with no SQL text: ${typeof config}`);
}

/** Where a statement ran: on the pool itself, or on a transaction's own client. */
export type StatementSite = "pool" | "transaction";

export function recordingDb(db: Db, onStatement: (text: string, site: StatementSite) => void): Db {
  const main = db.$pool;
  const pool = new Proxy(main, {
    get(target, prop) {
      if (prop === "query") {
        return (config: unknown, values?: unknown) => {
          onStatement(textOf(config), "pool");
          return target.query(config as pg.QueryConfig, values as unknown[] | undefined);
        };
      }
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, p) {
              if (p === "query") {
                return (config: unknown, values?: unknown) => {
                  onStatement(textOf(config), "transaction");
                  return c.query(config as pg.QueryConfig, values as unknown[] | undefined);
                };
              }
              const value = Reflect.get(c, p, c) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "$pool") return pool;
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}
