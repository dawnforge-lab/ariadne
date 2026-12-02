import { describe, expect, it } from "vitest";

import { closeDb, createDb } from "../../src/db/client.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

describe("createDb pools", () => {
  it("sizes the main pool from poolMax and the liveness pool at 1", async () => {
    const db = createDb(databaseUrl(), { poolMax: 3 });
    try {
      expect(db.$pool.options.max).toBe(3);
      expect(db.$live.$pool.options.max).toBe(1);
    } finally {
      await closeDb(db);
    }
  });

  it("defaults the main pool to 14", async () => {
    const db = createDb(databaseUrl());
    try {
      expect(db.$pool.options.max).toBe(14);
    } finally {
      await closeDb(db);
    }
  });

  it("closeDb ends both pools", async () => {
    const db = createDb(databaseUrl());
    await closeDb(db);
    expect(db.$pool.ended).toBe(true);
    expect(db.$live.$pool.ended).toBe(true);
  });

  it("closeDb still ends the other pool when one fails to end, then surfaces the error", async () => {
    const db = createDb(databaseUrl());
    const boom = new Error("main pool end failed");
    const realEnd = db.$pool.end.bind(db.$pool);
    db.$pool.end = (() => Promise.reject(boom)) as typeof db.$pool.end;
    try {
      await expect(closeDb(db)).rejects.toThrow(/main pool end failed/);
      expect(db.$live.$pool.ended).toBe(true);
    } finally {
      db.$pool.end = realEnd;
      await realEnd();
    }
  });

  it("closeDb surfaces both errors when both pools fail to end", async () => {
    const db = createDb(databaseUrl());
    const realMain = db.$pool.end.bind(db.$pool);
    const realLive = db.$live.$pool.end.bind(db.$live.$pool);
    db.$pool.end = (() => Promise.reject(new Error("main failed"))) as typeof db.$pool.end;
    db.$live.$pool.end = (() => Promise.reject(new Error("live failed"))) as typeof db.$pool.end;
    try {
      const error: unknown = await closeDb(db).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AggregateError);
      const messages = (error as AggregateError).errors.map((e: Error) => e.message);
      expect(messages).toEqual(["main failed", "live failed"]);
      expect((error as Error).message).toMatch(/both the main and the liveness pool/);
    } finally {
      db.$pool.end = realMain;
      db.$live.$pool.end = realLive;
      await realMain();
      await realLive();
    }
  });
});
