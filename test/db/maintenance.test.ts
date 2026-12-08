/**
 * 29f G1: which tables may the current role VACUUM/ANALYZE. The suite's role is
 * a superuser in the dev container; the refusals use a throwaway role of this
 * file's own and a throwaway schema of this file's own.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { assertCanMaintain, maintenanceBlockers } from "../../src/db/maintenance.js";
import { createNoMaintainRole, type NoMaintainRole } from "../helpers/no-maintain-role.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

let db: Db;
let role: NoMaintainRole;
let other: Db;
const emptySchema = `ariadne_test_empty_${randomBytes(6).toString("hex")}`;

beforeAll(async () => {
  db = createDb(databaseUrl());
  role = await createNoMaintainRole();
  other = createDb(role.url);
});

afterAll(async () => {
  // Drop the role whatever the closes do; then surface a close error.
  let closeError: unknown;
  try {
    if (other !== undefined) await closeDb(other);
    if (db !== undefined) await closeDb(db);
  } catch (error) {
    closeError = error;
  }
  if (role !== undefined) await role.drop();
  if (closeError !== undefined) throw closeError;
});

describe("maintenanceBlockers", () => {
  it("the suite's own role can maintain every table", async () => {
    expect(await maintenanceBlockers(db)).toEqual([]);
  });

  it("a role that owns nothing is refused, naming each table and its owner", async () => {
    await expect(assertCanMaintain(other)).rejects.toThrow(
      /role 'ariadne_test_nomaint_\w+' cannot VACUUM\/ANALYZE: pages \(owner \w+\), links/,
    );
    const blockers = await maintenanceBlockers(other);
    expect(blockers.map((b) => b.table)).toEqual([
      "pages", "links", "sitemap_urls", "url_params", "hreflang", "issues",
      "structured_data", "sitemap_hreflang", "render_a11y",
    ]);
  });

  it("a member of the owner role may maintain", async () => {
    const [first] = await maintenanceBlockers(other, ["pages"]);
    const owner = first?.owner;
    if (owner === null || owner === undefined) throw new Error("pages has no owner row");
    const admin = new pg.Client({ connectionString: databaseUrl() });
    await admin.connect();
    try {
      await admin.query(`grant "${owner}" to "${role.name}"`);
      expect(await maintenanceBlockers(other)).toEqual([]);
    } finally {
      await admin.query(`revoke "${owner}" from "${role.name}"`);
      await admin.end();
    }
  });

  it("a member of the TABLE owner's role may maintain (owner and database owner differ)", async () => {
    const ownerRole = await createNoMaintainRole();
    const schema = `ariadne_test_empty_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: databaseUrl() });
    await admin.connect();
    let scoped: Db | undefined;
    try {
      await admin.query(`create schema "${schema}"`);
      await admin.query(`create table "${schema}".pages (id int)`);
      await admin.query(`alter table "${schema}".pages owner to "${ownerRole.name}"`);
      await admin.query(`grant usage on schema "${schema}" to "${role.name}"`);
      const url = new URL(role.url);
      url.searchParams.set("options", `-c search_path=${schema}`);
      scoped = createDb(url.toString());
      expect(await maintenanceBlockers(scoped, ["pages"])).toEqual([{ table: "pages", owner: ownerRole.name }]);
      await admin.query(`grant "${ownerRole.name}" to "${role.name}"`);
      expect(await maintenanceBlockers(scoped, ["pages"])).toEqual([]);
    } finally {
      try {
        if (scoped !== undefined) await closeDb(scoped);
      } finally {
        await admin.query(`drop schema if exists "${schema}" cascade`);
        await admin.end();
        await ownerRole.drop();
      }
    }
  });

  it("a missing table is named as missing", async () => {
    const admin = new pg.Client({ connectionString: databaseUrl() });
    await admin.connect();
    try {
      await admin.query(`create schema "${emptySchema}"`);
      const url = new URL(databaseUrl());
      url.searchParams.set("options", `-c search_path=${emptySchema}`);
      const scoped = createDb(url.toString());
      try {
        expect(await maintenanceBlockers(scoped, ["pages"])).toEqual([{ table: "pages", owner: null }]);
        await expect(assertCanMaintain(scoped, ["pages"])).rejects.toThrow(
          /pages \(missing — run npm run db:migrate\)/,
        );
      } finally {
        await closeDb(scoped);
      }
    } finally {
      await admin.query(`drop schema if exists "${emptySchema}"`);
      await admin.end();
    }
  });
});
