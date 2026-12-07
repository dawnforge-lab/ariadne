/**
 * Phase 29f G2 (Task 12): run lanes. `withLanes(db, lanes, label)` is a `Db`
 * whose main-pool checkouts — plain queries and transactions — are capped at
 * `lanes` at once, FIFO, so one run can never hold more of the pool than the
 * boot budget gave it. A query that asks for a second lane while its own async
 * chain already holds one is a loud error, never a silent wait (hard rule 7).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { withLanes } from "../../src/db/lanes.js";
import { recordingDb } from "../helpers/recording-db.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

const SAMPLE_MS = 5;
const DOUBLE_HOLD = "a query asked for a second database connection while this run's same task already holds one";

let db: Db;

beforeAll(() => {
  // A pool of its own, larger than any lane count here, so a cap that holds is
  // the lanes' doing and not the pool's.
  db = createDb(databaseUrl(), { poolMax: 8 });
});

afterAll(async () => {
  if (db !== undefined) await closeDb(db);
});

/** Run `work`, sampling the main pool's busy clients every 5 ms; answer the highest seen. */
async function peakOf<T>(work: () => Promise<T>): Promise<{ max: number; result: T }> {
  let max = 0;
  const sample = (): void => {
    max = Math.max(max, db.$pool.totalCount - db.$pool.idleCount);
  };
  const timer = setInterval(sample, SAMPLE_MS);
  try {
    const result = await work();
    return { max, result };
  } finally {
    clearInterval(timer);
    sample();
  }
}

describe("withLanes (29f G2)", () => {
  it("five concurrent queries on two lanes never hold more than two main-pool clients, and all finish", async () => {
    const laned = withLanes(db, 2, "lanes-test");
    const started = Date.now();
    const { max, result } = await peakOf(() =>
      Promise.all(
        Array.from({ length: 5 }, (_, i) => laned.execute<{ i: number }>(sql`select pg_sleep(0.2), ${i}::int as i`)),
      ),
    );
    expect(result.map((r) => r.rows[0]!.i)).toEqual([0, 1, 2, 3, 4]);
    expect(max, "the sampler saw no busy client: it is reading the wrong pool").toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(2);
    // Five 200 ms sleeps on two lanes take three rounds.
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });

  it("serves waiting queries first come, first served", async () => {
    const laned = withLanes(db, 1, "lanes-fifo");
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        laned.execute(sql`select pg_sleep(0.05)`).then(() => {
          order.push(i);
        }),
      ),
    );
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it("a transaction holds one lane for its whole length, on a client of its own", async () => {
    const laned = withLanes(db, 1, "lanes-tx");
    const events: string[] = [];
    let txPid = -1;
    const tx = laned.transaction(async (t) => {
      events.push("tx begun");
      const [row] = (await t.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows;
      txPid = row!.pid;
      await t.execute(sql`select pg_sleep(0.3)`);
      events.push("tx done");
    });
    // Asked for while the transaction holds the only lane: it waits for it.
    await new Promise((r) => setTimeout(r, 50));
    const plain = laned.execute<{ pid: number; xact: string }>(sql`select pg_backend_pid() as pid`).then((r) => {
      events.push("plain done");
      return r.rows[0]!.pid;
    });
    await Promise.all([tx, plain]);
    expect(events).toEqual(["tx begun", "tx done", "plain done"]);
    expect(txPid).toBeGreaterThan(0);
  });

  it("two transactions on two lanes run at once, each on its own client", async () => {
    const laned = withLanes(db, 2, "lanes-tx2");
    const pids = await Promise.all(
      [0, 1].map((i) =>
        laned.transaction(async (t) => {
          await t.execute(sql`select pg_sleep(0.1)`);
          // Each transaction sees its own uncommitted write only.
          await t.execute(sql`create temporary table if not exists lanes_probe (i int) on commit drop`);
          await t.execute(sql`insert into lanes_probe values (${i})`);
          const seen = (await t.execute<{ n: number }>(sql`select count(*)::int as n from lanes_probe`)).rows[0]!.n;
          expect(seen).toBe(1);
          return (await t.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]!.pid;
        }),
      ),
    );
    expect(new Set(pids).size).toBe(2);
  });

  it("a query on the outer laned Db inside its own transaction's callback throws the double-hold sentence", async () => {
    const laned = withLanes(db, 2, "lanes-double");
    const error = await laned
      .transaction(async () => {
        await laned.execute(sql`select 1`);
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    // drizzle wraps a driver throw in its "Failed query" error; the sentence is its cause.
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^Failed query: select 1/);
    expect(((error as Error).cause as Error).message).toBe(`lanes-double: ${DOUBLE_HOLD}`);
    // The lane was given back: the Db still serves.
    expect((await laned.execute<{ one: number }>(sql`select 1 as one`)).rows[0]!.one).toBe(1);
  });

  it("a second transaction on the outer laned Db inside a transaction's callback throws the sentence too", async () => {
    const laned = withLanes(db, 2, "lanes-nested");
    const error = await laned
      .transaction(async () => {
        // A rejection, never a synchronous throw: drizzle's own API shape.
        let inner: Promise<void> | undefined;
        expect(() => {
          inner = laned.transaction(async (t) => {
            await t.execute(sql`select 1`);
          });
        }).not.toThrow();
        await inner;
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((error as Error).message).toBe(`lanes-nested: ${DOUBLE_HOLD}`);
  });

  it("siblings started before a lane is held are not a double hold", async () => {
    const laned = withLanes(db, 1, "lanes-siblings");
    // Two sibling tasks of one run, each a transaction and a query after it:
    // on one lane they wait for each other, they never throw.
    const task = async (i: number): Promise<number> => {
      await laned.transaction(async (t) => {
        await t.execute(sql`select pg_sleep(0.05)`);
      });
      return (await laned.execute<{ i: number }>(sql`select ${i}::int as i`)).rows[0]!.i;
    };
    expect(await Promise.all([task(1), task(2), task(3)])).toEqual([1, 2, 3]);
  });

  it("two laned Dbs are two runs: one's transaction may query the other", async () => {
    const a = withLanes(db, 1, "lanes-a");
    const b = withLanes(db, 1, "lanes-b");
    const got = await a.transaction(async () => (await b.execute<{ n: number }>(sql`select 7 as n`)).rows[0]!.n);
    expect(got).toBe(7);
  });

  it("refuses a lane count that is not a positive integer", () => {
    expect(() => withLanes(db, 0, "zero")).toThrow(/^withLanes: zero: lanes must be a positive integer, got 0$/);
    expect(() => withLanes(db, 1.5, "half")).toThrow(/^withLanes: half: lanes must be a positive integer, got 1\.5$/);
    expect(() => withLanes(db, Number.NaN, "nan")).toThrow(/lanes must be a positive integer/);
  });

  it("refuses to lane a Db that is already laned", () => {
    const laned = withLanes(db, 2, "outer");
    expect(() => withLanes(laned, 1, "inner")).toThrow(/^withLanes: inner: the Db is already laned \(outer\)/);
  });

  it("keeps the main pool as $pool and leaves $live alone: a heartbeat completes while every lane is held", async () => {
    const laned = withLanes(db, 1, "lanes-live");
    expect(laned.$pool).toBe(db.$pool);
    expect(laned.$live).toBe(db.$live);
    let txDone = false;
    let beatDoneWhileHeld = false;
    const tx = laned.transaction(async (t) => {
      await t.execute(sql`select pg_sleep(0.3)`);
      txDone = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    await laned.$live.execute(sql`select 1`);
    beatDoneWhileHeld = !txDone;
    await tx;
    expect(beatDoneWhileHeld).toBe(true);
  });

  it("refuses a BEGIN on the shared laned pool, and a client asked for outside a transaction", async () => {
    // What the driver is handed (`$client`): were a later drizzle to run a
    // transaction's BEGIN on it rather than on a client of its own, the
    // statements after it would land on whatever pool clients they got.
    const laned = withLanes(db, 1, "lanes-guard");
    const client = (laned as unknown as { $client: { query(t: string): Promise<unknown>; connect(): Promise<unknown> } })
      .$client;
    await expect(client.query("begin")).rejects.toThrow(
      /^lanes-guard: a transaction began on the laned pool itself instead of a client of its own/,
    );
    await expect(client.query("  START TRANSACTION")).rejects.toThrow(/began on the laned pool itself/);
    await expect(client.connect()).rejects.toThrow(
      /^lanes-guard: a laned pool was asked for a client outside a transaction of its own Db/,
    );
  });

  it("a savepoint inside a laned transaction runs on the transaction's own client", async () => {
    const laned = withLanes(db, 1, "lanes-savepoint");
    const { outer, inner, kept } = await laned.transaction(async (t) => {
      const outerPid = (await t.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]!.pid;
      await t.execute(sql`create temporary table lanes_sp (i int) on commit drop`);
      const innerPid = await t.transaction(async (sp) => {
        await sp.execute(sql`insert into lanes_sp values (1)`);
        return (await sp.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]!.pid;
      });
      // A savepoint rolled back undoes only its own work.
      await t
        .transaction(async (sp) => {
          await sp.execute(sql`insert into lanes_sp values (2)`);
          throw new Error("roll the savepoint back");
        })
        .catch(() => undefined);
      const rows = (await t.execute<{ i: number }>(sql`select i from lanes_sp order by i`)).rows.map((r) => r.i);
      return { outer: outerPid, inner: innerPid, kept: rows };
    });
    expect(inner).toBe(outer);
    expect(kept).toEqual([1]);
  });

  it("a BEGIN that fails does not keep its lane: the client is destroyed, the lane given back, the error loud", async () => {
    // The driver runs BEGIN before the try/finally that releases its client.
    // Refused at the main pool for the first two transactions, BEGIN fails on
    // both lanes; were they leaked, the transactions after would wait forever.
    let refusals = 2;
    const dropped = new Error("connection dropped at BEGIN (test rig)");
    const rigged = recordingDb(db, (text, site) => {
      if (site === "transaction" && /^\s*begin\b/i.test(text) && refusals > 0) {
        refusals -= 1;
        throw dropped;
      }
    });
    const laned = withLanes(rigged, 2, "lanes-begin");
    const errors = await Promise.all(
      [0, 1].map(() =>
        laned
          .transaction(async (t) => {
            await t.execute(sql`select 1`);
          })
          .then(
            () => null,
            (e: unknown) => e as Error,
          ),
      ),
    );
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toBe(
        "lanes-begin: the driver never released its transaction client; it was destroyed and its lane given back",
      );
      // The BEGIN's own failure is kept, as drizzle reported it.
      const driver = error!.cause as Error;
      expect(driver.message).toMatch(/^Failed query: begin/);
      expect(driver.cause).toBe(dropped);
    }
    // Both lanes are free again: two transactions at once complete.
    const done = await Promise.all(
      [0, 1].map((i) =>
        laned.transaction(async (t) => (await t.execute<{ i: number }>(sql`select ${i}::int as i`)).rows[0]!.i),
      ),
    );
    expect(done).toEqual([0, 1]);
  });

  it("gives the lane back when a query fails", async () => {
    const laned = withLanes(db, 1, "lanes-fail");
    await expect(laned.execute(sql`select * from no_such_table_lanes`)).rejects.toThrow();
    await expect(
      laned.transaction(async (t) => {
        await t.execute(sql`select * from no_such_table_lanes`);
      }),
    ).rejects.toThrow();
    expect((await laned.execute<{ one: number }>(sql`select 1 as one`)).rows[0]!.one).toBe(1);
  });
});
