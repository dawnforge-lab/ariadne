/**
 * A throwaway login role that owns nothing, so it cannot VACUUM/ANALYZE any of
 * the rules' tables (29f G1). The suite's own role is a superuser in the dev
 * container, which is why this exists. Each caller creates its OWN role
 * (`ariadne_test_nomaint_<random>`) and drops only that one.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";

export interface NoMaintainRole {
  name: string;
  /** DATABASE_URL with this role's credentials. */
  url: string;
  /** `drop owned by` then `drop role`: this role only. */
  drop(): Promise<void>;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export async function createNoMaintainRole(): Promise<NoMaintainRole> {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  const name = `ariadne_test_nomaint_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  async function drop(): Promise<void> {
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`drop owned by ${quoteIdent(name)}`);
      await cleanup.query(`drop role ${quoteIdent(name)}`);
    } finally {
      await cleanup.end();
    }
  }
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  let created = false;
  try {
    const { rows } = await admin.query<{ db: string }>("select current_database() as db");
    const dbName = rows[0]?.db;
    if (dbName === undefined) throw new Error("current_database() returned no row");
    await admin.query(`create role ${quoteIdent(name)} login password '${password}'`);
    created = true;
    await admin.query(`grant connect on database ${quoteIdent(dbName)} to ${quoteIdent(name)}`);
    await admin.query(`grant usage on schema public to ${quoteIdent(name)}`);
  } catch (error) {
    // The role exists but setup failed: do not leave it behind.
    if (created) await drop();
    throw error;
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.username = name;
  url.password = password;
  return {
    name,
    url: url.toString(),
    drop,
  };
}
