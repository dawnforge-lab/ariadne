/**
 * Run lanes (Phase 29f G2, Task 12): one run — a crawl, a render pass, a rules
 * run — holds at most `lanes` clients of the main pool at once, BY CONSTRUCTION.
 * The boot budget (`assertPoolBudget`, src/db/pool-budget.ts) is arithmetic over
 * those lane counts, so it is true however many handlers, workers or
 * derivations a run keeps in flight: they wait for a lane, first come first
 * served, rather than taking the pool from every other run of the process.
 *
 * HOW DRIZZLE IS GIVEN THE LANES. `withLanes` builds a fresh drizzle over a
 * `LanedPool`, an object with the two members drizzle-orm 0.45's node-postgres
 * driver uses (node_modules/drizzle-orm/node-postgres/session.js):
 *
 *  - `query(config, params)` for every plain statement — taken here with one
 *    lane, run on the main pool (`pool.query` checks a client out and returns
 *    it), the lane given back when it settles;
 *  - `connect()` for every TRANSACTION. The driver decides whether to take a
 *    dedicated client with `client instanceof Pool ||
 *    constructor.name.includes("Pool")`; this class is named `LanedPool` for
 *    that second test, so `transaction()` connects, runs BEGIN … COMMIT on the
 *    client it got and releases it. The client is taken with a lane, which
 *    goes back on `release()`. Were a later driver to run BEGIN on the shared
 *    object instead, `query` refuses it loudly (`refuseBegin`): a transaction
 *    spread over whichever pool clients its statements happened to get would
 *    be no transaction at all.
 *
 * A DOUBLE HOLD IS A LOUD ERROR, NOT A WAIT (hard rule 7). Code that holds a
 * lane — inside a transaction's callback — and asks the same laned Db for
 * another waits on itself: with every lane so held, the run deadlocks without a
 * word. So the transaction runs in an `AsyncLocalStorage` scope that marks this
 * laned Db held by the callback's async chain, and a plain query or another
 * transaction asked for from inside that chain throws
 * `<label>: a query asked for a second database connection while this run's
 * same task already holds one`. The mark is set INSIDE the transaction's own
 * scope (`marks.run`), so sibling tasks of the same run (a `Promise.all` of
 * handlers, separate render workers) started before it never inherit it: each
 * takes its own lane and waits its turn. Two laned Dbs are two runs; a
 * transaction on one may query the other. The check catches only the SAME
 * async chain asking twice: a transaction callback that awaits a query a
 * sibling task started still deadlocks, silently, once every lane is held
 * that way — such code must not be written.
 *
 * A TRANSACTION THAT NEVER RELEASES ITS CLIENT is caught too. The driver runs
 * BEGIN before the try/finally that releases the client, so a BEGIN that
 * throws (a dropped connection) would keep the client, and its lane, forever.
 * `transaction` checks its mark when the driver's call settles: a client still
 * held is released with an error (pg destroys it rather than pooling it), the
 * lane given back, and the run's error says so, carrying the driver's own as
 * its `cause`.
 *
 * `$pool` stays the main pool (metrics, the gate's sampler and the scheduler
 * read it; nothing checks a client out of it directly), and `$live` the
 * heartbeat's own pool, untouched: a run cannot make a live process look dead.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";

import type { Db } from "./client.js";
import * as schema from "./schema.js";

/** One transaction's mark on its async chain: it holds (or is taking) a lane of `pool`. */
interface Mark {
  readonly pool: LanedPool;
  held: boolean;
  /** While `held`: gives the client (destroyed, with an error) and its lane back. */
  release: ((error: Error) => void) | null;
  readonly parent: Mark | undefined;
}

const marks = new AsyncLocalStorage<Mark>();

/** Every laned Db, with its label: a laned Db is never laned again. */
const lanedLabels = new WeakMap<Db, string>();

/** A FIFO counting semaphore: `take` waits for one of `size` lanes, `give` hands it to the next waiter. */
class Lanes {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly size: number,
    private readonly label: string,
  ) {
    this.free = size;
  }

  take(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  give(): void {
    const next = this.waiting.shift();
    if (next !== undefined) {
      next();
      return;
    }
    if (this.free >= this.size) {
      throw new Error(`${this.label}: a lane was given back that was never taken`);
    }
    this.free += 1;
  }
}

/** The statement text of a `pg` query argument: a string, or a config object's `text`. */
export function textOf(config: unknown): string {
  if (typeof config === "string") return config;
  if (typeof config === "object" && config !== null && typeof (config as { text?: unknown }).text === "string") {
    return (config as { text: string }).text;
  }
  throw new TypeError(`a laned query was given neither SQL text nor a query config: ${typeof config}`);
}

const BEGIN = /^\s*(begin|start\s+transaction)\b/i;

/**
 * What the driver is handed instead of the main pool. Named `…Pool` on purpose:
 * see the module header (drizzle's dedicated-client test).
 */
class LanedPool {
  private readonly lanes: Lanes;

  constructor(
    private readonly pool: pg.Pool,
    size: number,
    readonly label: string,
  ) {
    this.lanes = new Lanes(size, label);
  }

  /** A plain statement: one lane for as long as it runs. */
  async query(config: unknown, values?: unknown): Promise<unknown> {
    this.refuseSecondHold();
    this.refuseBegin(config);
    await this.lanes.take();
    try {
      return await this.pool.query(config as pg.QueryConfig, values as unknown[] | undefined);
    } finally {
      this.lanes.give();
    }
  }

  /**
   * A transaction's client, with its lane; `release()` gives both back. Only
   * ever called by the driver's `transaction`, inside the scope `transaction`
   * (below) opened for it: anything else connecting is a defect, refused.
   */
  async connect(): Promise<{ query: pg.PoolClient["query"]; release: (error?: Error | boolean) => void }> {
    const mark = marks.getStore();
    if (mark === undefined || mark.pool !== this || mark.held) {
      throw new Error(
        `${this.label}: a laned pool was asked for a client outside a transaction of its own Db; ` +
          "only drizzle's transaction() may connect",
      );
    }
    await this.lanes.take();
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      this.lanes.give();
      throw error;
    }
    let released = false;
    const release = (error?: Error | boolean): void => {
      if (released) throw new Error(`${this.label}: a transaction's client was released twice`);
      released = true;
      mark.held = false;
      mark.release = null;
      try {
        client.release(error);
      } finally {
        this.lanes.give();
      }
    };
    mark.held = true;
    mark.release = release;
    return { query: client.query.bind(client) as pg.PoolClient["query"], release };
  }

  /**
   * Run a transaction (`begin`) in a scope that marks this pool held by its
   * chain; a client the driver left unreleased is destroyed and its lane given
   * back (module header). Async, so every refusal is a rejection, as drizzle's
   * own `transaction` gives it.
   */
  async transaction<T>(begin: () => Promise<T>): Promise<T> {
    // Before the scope: a transaction asked for from inside another of this
    // Db's transactions is itself a second hold.
    this.refuseSecondHold();
    const mark: Mark = { pool: this, held: false, release: null, parent: marks.getStore() };
    let failed = false;
    let failure: unknown;
    let value: T | undefined;
    try {
      value = await marks.run(mark, begin);
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (mark.held) {
      const leak = new Error(
        `${this.label}: the driver never released its transaction client; it was destroyed and its lane given back`,
        ...(failed ? [{ cause: failure }] : []),
      );
      mark.release!(leak);
      throw leak;
    }
    if (failed) throw failure;
    return value as T;
  }

  /** Throw the double-hold sentence when the calling async chain already holds a lane of this pool. */
  private refuseSecondHold(): void {
    for (let mark = marks.getStore(); mark !== undefined; mark = mark.parent) {
      if (mark.pool === this && mark.held) {
        throw new Error(
          `${this.label}: a query asked for a second database connection while this run's same task already holds one`,
        );
      }
    }
  }

  /** A BEGIN on the shared object would spread one transaction over many clients: refused (module header). */
  private refuseBegin(config: unknown): void {
    if (BEGIN.test(textOf(config))) {
      throw new Error(
        `${this.label}: a transaction began on the laned pool itself instead of a client of its own; ` +
          "the drizzle driver no longer connects a dedicated client for a laned pool",
      );
    }
  }
}

/**
 * A `Db` whose main-pool checkouts — plain queries and transactions — are
 * capped at `lanes` at once, FIFO, delegating to `db.$pool`. `$pool` is that
 * main pool and `$live` the same heartbeat pool, untouched. `label` names the
 * run in every error the lanes raise. Refuses `lanes` that is not a positive
 * integer, and a `db` that is already laned (its lanes would be bypassed).
 */
export function withLanes(db: Db, lanes: number, label: string): Db {
  if (!Number.isInteger(lanes) || lanes < 1) {
    throw new RangeError(`withLanes: ${label}: lanes must be a positive integer, got ${lanes}`);
  }
  const outer = lanedLabels.get(db);
  if (outer !== undefined) {
    throw new Error(`withLanes: ${label}: the Db is already laned (${outer}); a run is laned once, where it starts`);
  }
  const pool = new LanedPool(db.$pool, lanes, label);
  // The driver types its client as a `pg` pool or client; `LanedPool` has the
  // two members it uses (module header), which is the whole contract.
  const base = drizzle(pool as unknown as pg.Pool, { schema });
  const baseTransaction = base.transaction.bind(base);
  const transaction: typeof base.transaction = (fn, config) => pool.transaction(() => baseTransaction(fn, config));
  const laned: Db = Object.assign(base, { $pool: db.$pool, $live: db.$live, transaction });
  lanedLabels.set(laned, label);
  return laned;
}
