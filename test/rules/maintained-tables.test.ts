/**
 * 29f G1: `src/rules/run.ts` names tables in VACUUM/ANALYZE only from
 * `MAINTAINED_TABLES`, so the boot check and the statements cannot drift.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { MAINTAINED_TABLES } from "../../src/db/maintenance.js";
import { vacuumPages } from "../../src/rules/run.js";
import { createNoMaintainRole, type NoMaintainRole } from "../helpers/no-maintain-role.js";

const source = readFileSync(join(import.meta.dirname, "..", "..", "src/rules/run.ts"), "utf8");

/** Every `sql` template that starts a VACUUM or ANALYZE statement. */
function maintenanceStatements(): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/sql`\s*(?:VACUUM|ANALYZE)\b(?:[^`$]|\$(?!\{)|\$\{(?:[^{}`]|`[^`]*`)*\})*`/g)) found.push(m[0]);
  return found;
}

describe("run.ts VACUUM/ANALYZE statements", () => {
  it("names only maintained tables in VACUUM/ANALYZE", () => {
    const statements = maintenanceStatements();
    expect(statements.length).toBeGreaterThanOrEqual(3);
    const known = new Set<string>(MAINTAINED_TABLES);
    for (const statement of statements) {
      const literal = statement
        .replace(/\$\{(?:[^{}`]|`[^`]*`)*\}/g, " ")
        .replace(/^sql`\s*(VACUUM|ANALYZE)/, "")
        .replace(/\([^)]*\)/g, " ")
        .replace(/`/g, " ");
      for (const word of literal.split(/[\s,]+/).filter((w) => w !== "")) {
        expect(known.has(word), `"${word}" in ${statement}`).toBe(true);
      }
    }
  });

  it("never hard-codes the full nine-table list, and interpolates the constant", () => {
    for (const statement of maintenanceStatements()) {
      const literal = statement.replace(/\$\{(?:[^{}`]|`[^`]*`)*\}/g, "");
      const named = MAINTAINED_TABLES.filter((t) => new RegExp(`\\b${t}\\b`).test(literal));
      expect(named.length, statement).toBeLessThan(MAINTAINED_TABLES.length);
    }
    expect(source).toMatch(/MAINTAINED_TABLES\.map/);
  });
});

describe("vacuumPages", () => {
  let role: NoMaintainRole;
  let other: Db;
  beforeAll(async () => {
    role = await createNoMaintainRole();
    other = createDb(role.url);
  });
  afterAll(async () => {
    await closeDb(other);
    await role.drop();
  });

  it("refuses when the role lost ownership", async () => {
    await expect(vacuumPages(other, "crawl_x")).rejects.toThrow(
      /role 'ariadne_test_nomaint_\w+' cannot VACUUM\/ANALYZE: pages \(owner \w+\)/,
    );
  });
});
