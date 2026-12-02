/**
 * A GUARD over the suite itself (29f G2): every service a pass-running test
 * builds sets `maxApiRunsPerTenant`.
 *
 * The per-tenant cap on synchronous passes is counted in the database across
 * every process, and the suite's files run in parallel over one database as
 * the one tenant `local`. A file that runs `crawl_rules` or `crawl_render`
 * through a service left at the default cap (1) is therefore refused
 * `TENANT_BUSY` whenever another file's pass overlaps it — a flake, not a
 * failure. This scan makes the omission a failure instead: in every test file
 * that runs a pass, each object literal with a `credentialKeys` property (the
 * one key every `ServiceConfig` must carry) either names `maxApiRunsPerTenant`
 * or spreads another config (`...config`), which is then checked where it is
 * written. Read with the TypeScript parser, so a comment or a string that
 * mentions a key is never mistaken for one.
 *
 * The fix for a failure is `maxApiRunsPerTenant: SUITE_TENANT_API_RUNS`
 * (test/helpers/credential-keys.ts), or an `ALLOWED` entry with its reason.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const TEST_DIR = join(ROOT, "test");

/** Files exempt from the scan, each with its reason. */
const ALLOWED: Readonly<Record<string, string>> = {
  "test/api/run-caps.test.ts":
    "it is about the caps: its tenants are its own (runcaps-*) and each service sets the caps it tests",
  "test/db/pool-peak.test.ts":
    "its one service sets the cap; the other `credentialKeys` literal is `startWorker`'s options, which have no tenant API cap",
  "test/api/suite-tenant-cap-guard.test.ts": "this file: its fixtures are sources under test, not services",
};

/** A file runs a synchronous pass when it calls one, over either transport. */
const RUNS_A_PASS =
  /runRulesForCrawl\(|renderCrawl\(|["'`]crawl_(?:rules|render)["'`]|\/(?:rules|render)["'`?]/;

/** The `credentialKeys` object literals of a source that lack the cap and spread nothing, as `line: text`. */
function uncappedConfigs(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const nameOf = (p: ts.ObjectLiteralElementLike): string | null =>
    p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const names = node.properties.map(nameOf);
      const spreads = node.properties.some((p) => ts.isSpreadAssignment(p));
      if (names.includes("credentialKeys") && !names.includes("maxApiRunsPerTenant") && !spreads) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        found.push(`${line}: ${node.getText(file).replace(/\s+/g, " ").slice(0, 100)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Every `.ts` file under `dir`. */
function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...tsFiles(path));
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("the suite's pass-running services set maxApiRunsPerTenant (29f G2)", () => {
  const passFiles = tsFiles(TEST_DIR)
    .map((path) => ({ rel: relative(ROOT, path), source: readFileSync(path, "utf8") }))
    .filter(({ rel, source }) => ALLOWED[rel] === undefined && RUNS_A_PASS.test(source));

  it("no test file that runs a pass builds a service at the default tenant cap", () => {
    const offenders = passFiles.flatMap(({ rel, source }) =>
      uncappedConfigs(rel, source).map((where) => `${rel}:${where}`),
    );
    expect(
      offenders,
      "set maxApiRunsPerTenant: SUITE_TENANT_API_RUNS on these configs (see the module header)",
    ).toEqual([]);
  });

  it("reads something: the scan finds pass-running files and the configs in them", () => {
    expect(passFiles.length).toBeGreaterThan(20);
    const configs = passFiles.filter(({ source }) => /maxApiRunsPerTenant: SUITE_TENANT_API_RUNS/.test(source));
    expect(configs.length).toBeGreaterThan(20);
  });

  it("names an uncapped config, and passes a capped one or one that spreads a config", () => {
    const bad = 'createApiServer({ db, config: { credentialKeys: K, token: "t", allowedDomains: [] } });';
    expect(uncappedConfigs("bad.ts", bad)).toHaveLength(1);
    // A comment or a string that mentions the key is not a property.
    const commented = `// maxApiRunsPerTenant\n${bad}\nconst s = "maxApiRunsPerTenant";`;
    expect(uncappedConfigs("commented.ts", commented)).toHaveLength(1);
    const capped = "new ApiService(db, { credentialKeys: K, maxApiRunsPerTenant: N, allowedDomains: [] });";
    expect(uncappedConfigs("capped.ts", capped)).toEqual([]);
    const spread = "createApiServer({ db, config: { ...config, credentialKeys: keys, token } });";
    expect(uncappedConfigs("spread.ts", spread)).toEqual([]);
  });

  it("knows a pass when a file runs one, and not otherwise", () => {
    expect(RUNS_A_PASS.test('await call("POST", `/crawls/${id}/rules`)')).toBe(true);
    expect(RUNS_A_PASS.test('client.callTool({ name: "crawl_render", arguments })')).toBe(true);
    expect(RUNS_A_PASS.test("await service.runRulesForCrawl(LOCAL_TENANT, id)")).toBe(true);
    expect(RUNS_A_PASS.test('import { mkPage } from "../rules/mk-page.js";')).toBe(false);
    expect(RUNS_A_PASS.test('import { x } from "../../src/crawl/render/run-render.js";')).toBe(false);
  });
});
