import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { instances } from "../../src/db/schema.js";
import { heartbeat, registerInstance, stopInstance } from "../../src/worker/instance.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

let db: Db;
let id: string;

beforeAll(async () => {
  db = createDb(databaseUrl(), { poolMax: 2 });
  await runMigrations(db);
  id = await registerInstance(db, "api");
});

afterAll(async () => {
  try {
    await stopInstance(db, id);
    await db.delete(instances).where(eq(instances.id, id));
  } finally {
    await closeDb(db);
  }
});

async function heartbeatAt(): Promise<Date> {
  const [row] = await db.select({ at: instances.heartbeatAt }).from(instances).where(eq(instances.id, id));
  if (row === undefined) throw new Error("instance row missing");
  return row.at;
}

describe("heartbeat on the liveness pool", () => {
  it("the heartbeat advances while the main pool is saturated", async () => {
    const before = await heartbeatAt();
    await new Promise((r) => setTimeout(r, 20));
    const held = [await db.$pool.connect(), await db.$pool.connect()];
    try {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("heartbeat did not complete within 1000 ms")), 1_000);
      });
      try {
        await Promise.race([heartbeat(db, id, [], { warnAfterMs: 60_000, log: () => undefined }), timeout]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      for (const client of held) client.release();
    }
    expect((await heartbeatAt()).getTime()).toBeGreaterThan(before.getTime());
  });

  it("a slow beat is logged", async () => {
    const lines: string[] = [];
    await heartbeat(db, id, [], { warnAfterMs: 0, log: (line) => lines.push(line) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/beat took \d+ ms/);
    expect(lines[0]).toContain(`heartbeat: instance ${id} beat took`);
    expect(lines[0]).toContain("(over 0 ms, half the liveness window)");
  });

  it("a quick beat logs nothing", async () => {
    const lines: string[] = [];
    await heartbeat(db, id, [], { warnAfterMs: 60_000, log: (line) => lines.push(line) });
    expect(lines).toEqual([]);
  });
});
