/**
 * Phase 29e gate tooling: export and compare a crawl's judgement, its findings
 * and its metrics.
 *
 * The 29e gate judges copies of one unjudged crawl from two checkouts (main and
 * the branch) and needs proof that the background link chain left the
 * judgement unchanged. scripts/gate-derived.ts proves it for the derived page
 * columns; this proves it for what the rules wrote.
 *
 *   --export --crawl <id> --out <file> [--smoke]
 *       One JSON object per line. Findings first,
 *       `{kind:"issue", ruleId, pageUrl, severity, dedupeKey, details}`, ordered
 *       by `rule_id, details->>'pageUrl', dedupe_key, details::text` (byte order,
 *       a page-less finding last); then metrics,
 *       `{kind:"metric", metricId, scope, scopeValue, value}`, ordered by
 *       `metric_id, scope, scope_value`. Rows are read through a server-side
 *       cursor and written as they arrive, so memory is O(batch), not O(rows).
 *
 *   --compare <a> <b>
 *       A streaming merge of two exports. Exports are compared as multisets of
 *       lines: a line on one side only is a difference, and so is a finding or
 *       metric present on both sides with different content (counted once).
 *       Prints the first 20 and exits 1 on any.
 *
 *   DATABASE_URL=…/ariadne_gate29e_copy_… npx tsx scripts/gate-judgement.ts \
 *     --export --crawl <id> --out judgement.jsonl
 *
 * SAFETY. An export's database name must start with `ariadne_gate`; `--smoke`
 * lifts that so the script can be exercised on the dev database.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

import pg from "pg";

import { MAX_LISTED_DIFFERENCES } from "./gate-derived.js";

const GATE_DB_PREFIX = "ariadne_gate";
/** Rows fetched from the server-side cursor per round trip. */
const FETCH_ROWS = 2_000;
/** Characters of an export line quoted in a listed difference (the rule or metric id leads the line). */
const LISTED_LINE_CHARS = 300;

export interface JudgementDifferences {
  /** Every difference found, not only the listed ones. */
  differences: number;
  /** The first MAX_LISTED_DIFFERENCES of them. */
  listed: string[];
}

/** An export line's position in the export order: kind, then three fields; null sorts last. */
type SortKey = readonly [number, string | null, string | null, string | null];

interface ParsedLine {
  line: string;
  key: SortKey;
  /** What the difference message names. */
  label: string;
}

function str(record: Record<string, unknown>, name: string, where: string): string {
  const v = record[name];
  if (typeof v !== "string") throw new Error(`gate-judgement: ${where} '${name}' is not a string`);
  return v;
}

function parseLine(line: string, file: string, lineNo: number): ParsedLine {
  const where = `${file}:${lineNo}`;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new Error(`gate-judgement: ${where} is not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (typeof value !== "object" || value === null) throw new Error(`gate-judgement: ${where} is not an object`);
  const r = value as Record<string, unknown>;
  if (r["kind"] === "issue") {
    const ruleId = str(r, "ruleId", where);
    const pageUrl = r["pageUrl"];
    if (pageUrl !== null && typeof pageUrl !== "string") throw new Error(`gate-judgement: ${where} 'pageUrl' is neither a string nor null`);
    const dedupeKey = str(r, "dedupeKey", where);
    str(r, "severity", where);
    if (!("details" in r)) throw new Error(`gate-judgement: ${where} has no 'details' field`);
    return { line, key: [0, ruleId, pageUrl, dedupeKey], label: `issue ${ruleId} ${dedupeKey}${pageUrl === null ? "" : ` (${pageUrl})`}` };
  }
  if (r["kind"] === "metric") {
    const metricId = str(r, "metricId", where);
    const scope = str(r, "scope", where);
    const scopeValue = str(r, "scopeValue", where);
    if (!("value" in r)) throw new Error(`gate-judgement: ${where} has no 'value' field`);
    return { line, key: [1, metricId, scope, scopeValue], label: `metric ${metricId} ${scope}|${scopeValue}` };
  }
  throw new Error(`gate-judgement: ${where} 'kind' is neither "issue" nor "metric"`);
}

function compareField(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1; // NULL last, as the export's ORDER BY puts it
  if (b === null) return -1;
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return compareField(a[1], b[1]) || compareField(a[2], b[2]) || compareField(a[3], b[3]);
}

/** Async iterator of lines, enforcing non-decreasing export order (equal keys are a multiset's repeats). */
async function* readLines(file: string): AsyncGenerator<ParsedLine> {
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let lineNo = 0;
  let previous: ParsedLine | null = null;
  for await (const line of lines) {
    lineNo += 1;
    if (line === "") throw new Error(`gate-judgement: ${file}:${lineNo} is an empty line`);
    const parsed = parseLine(line, file, lineNo);
    if (previous !== null && compareKeys(previous.key, parsed.key) > 0) {
      throw new Error(
        `gate-judgement: ${file}:${lineNo} is not sorted (${parsed.label} after ${previous.label}); an export is sorted by its kind, then its ids`,
      );
    }
    previous = parsed;
    yield parsed;
  }
}

const quote = (line: string): string => (line.length > LISTED_LINE_CHARS ? `${line.slice(0, LISTED_LINE_CHARS)}…` : line);

/**
 * Merge-compare two exports. Memory is one line per file: both are sorted by
 * key, so a line missing from one side is found by advancing the other.
 */
export async function compareJudgementFiles(fileA: string, fileB: string): Promise<JudgementDifferences> {
  const result: JudgementDifferences = { differences: 0, listed: [] };
  const note = (message: string): void => {
    result.differences += 1;
    if (result.listed.length < MAX_LISTED_DIFFERENCES) result.listed.push(message);
  };
  const itA = readLines(fileA);
  const itB = readLines(fileB);
  const next = async (it: AsyncGenerator<ParsedLine>): Promise<ParsedLine | null> => {
    const step = await it.next();
    return step.done === true ? null : step.value;
  };
  try {
    let a = await next(itA);
    let b = await next(itB);
    while (a !== null || b !== null) {
      const order = a === null ? 1 : b === null ? -1 : compareKeys(a.key, b.key);
      if (order === 0) {
        const pa = a as ParsedLine;
        const pb = b as ParsedLine;
        if (pa.line !== pb.line) note(`${pa.label}: differs\n    a: ${quote(pa.line)}\n    b: ${quote(pb.line)}`);
        a = await next(itA);
        b = await next(itB);
      } else if (order < 0) {
        note(`${(a as ParsedLine).label}: only in ${fileA}\n    ${quote((a as ParsedLine).line)}`);
        a = await next(itA);
      } else {
        note(`${(b as ParsedLine).label}: only in ${fileB}\n    ${quote((b as ParsedLine).line)}`);
        b = await next(itB);
      }
    }
  } finally {
    await itA.return(undefined);
    await itB.return(undefined);
  }
  return result;
}

export interface ExportArgs { crawl: string; out: string; smoke: boolean }

/**
 * Stream the crawl's findings, then its metrics, to `out` through server-side
 * cursors, and return the number of lines written. A crawl with neither is an
 * error: an unjudged crawl exported by mistake would otherwise compare equal to
 * another unjudged one.
 */
export async function exportJudgement(args: ExportArgs): Promise<number> {
  const url = process.env["DATABASE_URL"];
  if (url === undefined || url === "") throw new Error("DATABASE_URL must be set (no fallback)");
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!args.smoke && !dbName.startsWith(GATE_DB_PREFIX)) {
    throw new Error(
      `refusing to run against '${dbName}': the gate runs only on a database whose name starts with '${GATE_DB_PREFIX}' (--smoke lifts this for a dev-database exercise)`,
    );
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const out = createWriteStream(args.out, { encoding: "utf8" });
  let lines = 0;
  try {
    const found = await client.query("select 1 from crawls where id = $1", [args.crawl]);
    if (found.rowCount === 0) throw new Error(`gate-judgement: crawl '${args.crawl}' not found in '${dbName}'`);
    await client.query("begin read only");
    const stream = async (cursor: string, query: string, shape: (r: Record<string, unknown>) => unknown): Promise<void> => {
      await client.query(`declare ${cursor} no scroll cursor for ${query}`, [args.crawl]);
      for (;;) {
        const batch = await client.query(`fetch ${FETCH_ROWS} from ${cursor}`);
        if (batch.rows.length === 0) break;
        let chunk = "";
        for (const r of batch.rows as Record<string, unknown>[]) chunk += `${JSON.stringify(shape(r))}\n`;
        lines += batch.rows.length;
        // Honour back-pressure so the file, not RAM, absorbs the stream.
        if (!out.write(chunk)) await once(out, "drain");
      }
      await client.query(`close ${cursor}`);
    };
    await stream(
      "judgement_issues",
      `select rule_id, details_jsonb->>'pageUrl' as page_url, severity, dedupe_key, details_jsonb
         from issues where crawl_id = $1
         order by rule_id collate "C", details_jsonb->>'pageUrl' collate "C", dedupe_key collate "C", details_jsonb::text collate "C"`,
      (r) => ({
        kind: "issue",
        ruleId: r["rule_id"],
        pageUrl: r["page_url"],
        severity: r["severity"],
        dedupeKey: r["dedupe_key"],
        details: r["details_jsonb"],
      }),
    );
    await stream(
      "judgement_metrics",
      `select metric_id, scope, scope_value, value_jsonb from metrics where crawl_id = $1
         order by metric_id collate "C", scope collate "C", scope_value collate "C"`,
      (r) => ({
        kind: "metric",
        metricId: r["metric_id"],
        scope: r["scope"],
        scopeValue: r["scope_value"],
        value: r["value_jsonb"],
      }),
    );
    await client.query("commit");
    if (lines === 0) {
      throw new Error(`gate-judgement: crawl '${args.crawl}' in '${dbName}' has no findings and no metrics; was it judged?`);
    }
  } finally {
    out.end();
    await once(out, "finish");
    await client.end();
  }
  console.log(`exported ${lines.toLocaleString()} findings and metrics of crawl ${args.crawl} (${dbName}) to ${args.out}`);
  return lines;
}

type Args = ({ mode: "export" } & ExportArgs) | { mode: "compare"; a: string; b: string };

function parseArgs(argv: readonly string[]): Args {
  const usage = "gate-judgement: --export --crawl <id> --out <file> [--smoke]  |  --compare <a> <b>";
  if (argv[0] === "--compare") {
    const [, a, b, ...rest] = argv;
    if (a === undefined || b === undefined || rest.length > 0 || a.startsWith("--") || b.startsWith("--")) {
      throw new RangeError(usage);
    }
    return { mode: "compare", a, b };
  }
  if (argv[0] !== "--export") throw new RangeError(usage);
  const values = new Map<string, string>();
  let smoke = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--smoke") {
      smoke = true;
    } else if (arg === "--crawl" || arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        throw new RangeError(`${arg} needs a value, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
      }
      values.set(arg, value);
      i += 1;
    } else {
      throw new RangeError(`gate-judgement: unknown argument ${JSON.stringify(arg)}. ${usage}`);
    }
  }
  const crawl = values.get("--crawl");
  const out = values.get("--out");
  if (crawl === undefined || out === undefined) throw new RangeError(`--crawl and --out are both required. ${usage}`);
  return { mode: "export", crawl, out, smoke };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === "export") {
    await exportJudgement(args);
    return 0;
  }
  const result = await compareJudgementFiles(args.a, args.b);
  if (result.differences === 0) {
    console.log("judgement identical (findings and metrics, line for line)");
    return 0;
  }
  console.error(`${result.differences.toLocaleString()} difference(s); first ${result.listed.length}:`);
  for (const d of result.listed) console.error(`  ${d}`);
  return 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
