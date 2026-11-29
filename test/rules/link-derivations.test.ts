/**
 * Phase 29e: which rules read the background link chain's output.
 *
 * `deriveClickDepth`, `deriveLinkCounts` and `deriveLinkScore` run alongside the
 * page and query rules (src/rules/run.ts). A query rule that reads a column they
 * write declares `readsLinkDerivations` and runs after the one wait; a rule that
 * reads one WITHOUT declaring it would read last run's value, or null on a
 * crawl's first judgement, and nothing at run time would say so. So the
 * declaration is pinned here against the source: the three declared rules, and
 * a scan that fails the moment another file starts reading a derived column.
 *
 * The scan reads tokens through the TypeScript scanner, so a comment that names
 * a column (src/rules/page/technical.ts explains why `structure.deep-page` is not
 * a page rule) is not a read. Identifiers are matched whole (`pages.clickDepth`,
 * an evidence key); string and template text is matched word by word (`p.click_depth`
 * inside a SQL template).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { buildRegistry } from "../../src/rules/index.js";
import { defineRule, RuleDefinitionError } from "../../src/rules/registry/registry.js";
import type { MetricRule, PageRule, QueryRule } from "../../src/rules/registry/types.js";
import { LINK_DERIVED_COLUMNS } from "../../src/rules/run.js";

const REPO = join(import.meta.dirname, "../..");

/** Every `.ts` file under `dir`, recursively, as repo-relative paths. */
function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(REPO, dir))) {
    const path = join(dir, entry);
    if (statSync(join(REPO, path)).isDirectory()) out.push(...tsFiles(path));
    else if (entry.endsWith(".ts")) out.push(path);
  }
  return out.sort();
}

const camel = (snake: string): string => snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Each derived column, in both spellings a source could use for it. */
const NAMES: readonly string[] = LINK_DERIVED_COLUMNS.flatMap((c) => [c, camel(c)]);

/** Tokens after which a `/` is division; anywhere else it opens a regex literal. */
const ENDS_EXPRESSION = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
]);

const TEXT_TOKENS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

/**
 * The derived-column names `file` uses outside comments, each with the token it
 * was found in. Template nesting is tracked so a `}` that closes an
 * interpolation is rescanned as the template's continuation rather than as code.
 */
function derivedReads(file: string): string[] {
  const text = readFileSync(join(REPO, file), "utf8");
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const hits: string[] = [];
  const stack: Array<"brace" | "template"> = [];
  let previous: ts.SyntaxKind = ts.SyntaxKind.Unknown;
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.OpenBraceToken) stack.push("brace");
    else if (kind === ts.SyntaxKind.TemplateHead) stack.push("template");
    else if (kind === ts.SyntaxKind.CloseBraceToken) {
      if (stack.pop() === "template") {
        kind = scanner.reScanTemplateToken(false);
        if (kind === ts.SyntaxKind.TemplateMiddle) stack.push("template");
      }
    } else if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      !ENDS_EXPRESSION.has(previous)
    ) {
      kind = scanner.reScanSlashToken();
    }
    const token = scanner.getTokenValue() ?? scanner.getTokenText();
    if (kind === ts.SyntaxKind.Identifier) {
      if (NAMES.includes(token)) hits.push(`${file}: identifier ${token}`);
    } else if (TEXT_TOKENS.has(kind)) {
      for (const name of NAMES) {
        if (new RegExp(`\\b${name}\\b`).test(token)) hits.push(`${file}: ${name} in text "${token.trim().slice(0, 80)}"`);
      }
    }
    previous = kind;
  }
  return hits;
}

describe("the rules that read the background link chain", () => {
  it("exactly the three link rules declare readsLinkDerivations", () => {
    const declared = buildRegistry()
      .byKind("query")
      .filter((r) => r.readsLinkDerivations === true)
      .map((r) => r.id);
    expect(new Set(declared)).toEqual(
      new Set(["structure.deep-page", "links.high-outlinks", "links.anchors-generic-only"]),
    );
  });

  it("no page-rule source and no shared helper reads a link-derived column", () => {
    const files = [...tsFiles("src/rules/page"), "src/rules/helpers.ts"];
    expect(files.length).toBeGreaterThan(1);
    expect(files.flatMap(derivedReads)).toEqual([]);
  });

  it("only link-graph.ts and link-hygiene.ts among the query sources read a link-derived column", () => {
    const readers = new Set(
      tsFiles("src/rules/query")
        .filter((f) => derivedReads(f).length > 0)
        .map((f) => relative("src/rules/query", f)),
    );
    expect(readers).toEqual(new Set(["link-graph.ts", "link-hygiene.ts"]));
  });

  it("no other src/rules module reads a link-derived column", () => {
    // The files that may mention a link-derived column, and why: the three
    // derivations write them; metric rules always run after the chain; run.ts
    // owns the list and the wait; registry/ and thresholds.ts only name them in
    // copy and config; the two query files are pinned by the test above.
    const allowed = (f: string): boolean =>
      [
        "src/rules/derive/click-depth.ts",
        "src/rules/derive/link-counts.ts",
        "src/rules/derive/link-score.ts",
        "src/rules/run.ts",
        "src/rules/thresholds.ts",
        "src/rules/query/link-graph.ts",
        "src/rules/query/link-hygiene.ts",
      ].includes(f) ||
      f.startsWith("src/rules/metric/") ||
      f.startsWith("src/rules/registry/");
    const files = tsFiles("src/rules");
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter((f) => !allowed(f)).flatMap(derivedReads);
    expect(offenders).toEqual([]);
  });

  it("defineRule refuses readsLinkDerivations on a page rule and on a metric rule, and any value but true", () => {
    const registry = buildRegistry();
    const page = registry.byKind("page")[0] as PageRule;
    const metric = registry.byKind("metric")[0] as MetricRule;
    const query = registry.byKind("query").find((r) => r.id === "structure.deep-page") as QueryRule;

    expect(() =>
      defineRule<PageRule>({ ...page, readsLinkDerivations: true } as PageRule),
    ).toThrow(RuleDefinitionError);
    expect(() =>
      defineRule<PageRule>({ ...page, readsLinkDerivations: true } as PageRule),
    ).toThrow(/a page rule runs before the chain finishes/);
    expect(() =>
      defineRule<MetricRule>({ ...metric, readsLinkDerivations: true } as MetricRule),
    ).toThrow(/the metric phase always runs after the chain/);
    expect(() =>
      defineRule<QueryRule>({ ...query, readsLinkDerivations: false as unknown as true }),
    ).toThrow(/readsLinkDerivations, when present, must be true/);
    // The declared rule itself is accepted as it ships.
    expect(defineRule<QueryRule>({ ...query }).readsLinkDerivations).toBe(true);
  });
});
