/**
 * TEST ONLY: the ids of every crawl already in the table, read once by a test
 * file before it starts any crawl of its own.
 *
 * A fixture server listens on a port the OS picks, and the OS recycles ports,
 * so a crawl that a crashed earlier run left behind can carry the very site
 * address this run's server now has (29f finish: loop-resume-staging found two
 * crawls of one 127.0.0.1 address, one of them a week old). A file that finds
 * "its" crawl by site address excludes these ids, so it never takes, waits on
 * or deletes another run's row. Crawls other files start concurrently need no
 * exclusion: each file's servers have their own ports.
 */
import type { Db } from "../../src/db/client.js";
import { crawls } from "../../src/db/schema.js";

export async function earlierCrawlIds(db: Db): Promise<ReadonlySet<string>> {
  const rows = await db.select({ id: crawls.id }).from(crawls);
  return new Set(rows.map((r) => r.id));
}
