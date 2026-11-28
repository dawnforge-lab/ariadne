import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { issues, metrics } from "../../src/db/schema.js";
import { compareJudgementFiles, exportJudgement } from "../../scripts/gate-judgement.js";
import { databaseUrl, dropCrawls, newMetricCrawl } from "../rules/metric-db.js";

const dir = mkdtempSync(join(tmpdir(), "gate-judgement-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const issueLine = (ruleId: string, pageUrl: string | null): string =>
  JSON.stringify({
    kind: "issue", ruleId, pageUrl, severity: "warning", dedupeKey: pageUrl ?? "-",
    details: pageUrl === null ? {} : { pageUrl },
  });
const metricLine = (metricId: string, value: unknown, scope = "site", scopeValue = ""): string =>
  JSON.stringify({ kind: "metric", metricId, scope, scopeValue, value });
function write(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => `${l}\n`).join(""));
  return path;
}

describe("compareJudgementFiles", () => {
  const base = [
    issueLine("meta.title.missing", "https://a.test/1"),
    issueLine("meta.title.missing", "https://a.test/2"),
    issueLine("site.robots", null),
    metricLine("site.health", { pages: 3 }),
    metricLine("urls.depth", 2, "page_type", "blog"),
  ];

  it("reports no difference for identical exports", async () => {
    const r = await compareJudgementFiles(write("eq-a", base), write("eq-b", base));
    expect(r).toEqual({ differences: 0, listed: [] });
  });

  it("lists a finding present in one export only, and a metric value that differs", async () => {
    const other = [
      base[0]!, // the second finding is gone
      base[2]!, metricLine("site.health", { pages: 4 }), base[4]!,
    ];
    const r = await compareJudgementFiles(write("d-a", base), write("d-b", other));
    expect(r.differences).toBe(2);
    expect(r.listed.some((l) => l.includes("meta.title.missing") && l.includes("https://a.test/2"))).toBe(true);
    expect(r.listed.some((l) => l.includes("site.health"))).toBe(true);
  });

  it("treats exports as multisets: the same finding twice versus once differs", async () => {
    const twice = [base[0]!, base[0]!, ...base.slice(1)];
    const r = await compareJudgementFiles(write("m-a", twice), write("m-b", base));
    expect(r.differences).toBe(1);
    expect(r.listed[0]).toContain("meta.title.missing");
  });

  it("lists at most 20 differences but counts them all", async () => {
    const many = Array.from({ length: 30 }, (_, i) => metricLine(`m.${String(i).padStart(2, "0")}`, i));
    const r = await compareJudgementFiles(write("l-a", many), write("l-b", []));
    expect(r.differences).toBe(30);
    expect(r.listed).toHaveLength(20);
  });

  it("throws on an out-of-order file rather than comparing it", async () => {
    await expect(compareJudgementFiles(write("s-a", base), write("s-b", [...base].reverse()))).rejects.toThrow(/sorted/);
  });
});

describe("exportJudgement against the database", () => {
  let db: Db;
  const created: string[] = [];
  let crawlId: string;

  beforeAll(async () => {
    db = createDb(databaseUrl());
    crawlId = await newMetricCrawl(db, "https://judge.example", created);
    await db.insert(issues).values([
      { crawlId, ruleId: "b.rule", severity: "info", dedupeKey: "k1", details: { pageUrl: "https://judge.example/z" } },
      { crawlId, ruleId: "a.rule", severity: "warning", dedupeKey: "k2", details: { pageUrl: "https://judge.example/y", x: 1 } },
      { crawlId, ruleId: "a.rule", severity: "warning", dedupeKey: "k0", details: { note: "no page" } },
    ]);
    await db.insert(metrics).values([
      { crawlId, metricId: "z.metric", scope: "site", scopeValue: "", value: 7 },
      { crawlId, metricId: "a.metric", scope: "page_type", scopeValue: "blog", value: { n: 1 } },
    ]);
  });
  afterAll(async () => {
    await dropCrawls(db, created);
    await closeDb(db);
  });

  it("refuses a database whose name does not start with ariadne_gate unless --smoke", async () => {
    await expect(exportJudgement({ crawl: crawlId, out: join(dir, "refused.jsonl"), smoke: false })).rejects.toThrow(
      /refusing to run against.*ariadne_gate/,
    );
  });

  it("exports findings then metrics in key order, and an export equals itself", async () => {
    const out = join(dir, "export-a.jsonl");
    const n = await exportJudgement({ crawl: crawlId, out, smoke: true });
    expect(n).toBe(5);
    const lines = readFileSync(out, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l["kind"], l["ruleId"] ?? l["metricId"]])).toEqual([
      ["issue", "a.rule"], ["issue", "a.rule"], ["issue", "b.rule"],
      ["metric", "a.metric"], ["metric", "z.metric"],
    ]);
    // The page-less finding sorts after the one with a page: SQL orders NULL last.
    expect(lines[0]!["pageUrl"]).toBe("https://judge.example/y");
    expect(lines[1]!["pageUrl"]).toBeNull();
    const again = join(dir, "export-b.jsonl");
    await exportJudgement({ crawl: crawlId, out: again, smoke: true });
    expect(await compareJudgementFiles(out, again)).toEqual({ differences: 0, listed: [] });
  });

  it("fails loudly for a crawl with no findings and no metrics", async () => {
    const empty = await newMetricCrawl(db, "https://empty.example", created);
    await expect(exportJudgement({ crawl: empty, out: join(dir, "empty.jsonl"), smoke: true })).rejects.toThrow(/judged/);
  });
});
