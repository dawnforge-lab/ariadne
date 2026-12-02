/**
 * 29f G1: the API, the worker and the MCP server refuse to start under a role
 * that cannot VACUUM/ANALYZE the rules' tables. REAL child processes of the
 * entrypoints, under a throwaway role of this file's own.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerTestChild } from "../setup/child-reaper.js";
import { TEST_CREDENTIAL_KEY_ENV } from "../helpers/credential-keys.js";
import { HEAP_CAP_NODE_FLAG, HEAP_CAP_TEST_ENV } from "../helpers/heap-cap.js";
import { createNoMaintainRole, type NoMaintainRole } from "../helpers/no-maintain-role.js";

const ROOT = join(import.meta.dirname, "..", "..");

let role: NoMaintainRole;
beforeAll(async () => {
  role = await createNoMaintainRole();
});
afterAll(async () => {
  await role.drop();
});

async function boot(script: string, env: Record<string, string>, databaseUrl: string = role.url): Promise<{ code: number | null; stderr: string; stdout: string }> {
  const proc = spawn(process.execPath, [HEAP_CAP_NODE_FLAG, "--import", "tsx", script], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...HEAP_CAP_TEST_ENV, DATABASE_URL: databaseUrl, ARIADNE_CREDENTIALS_KEY: TEST_CREDENTIAL_KEY_ENV, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  registerTestChild(proc);
  let stderr = "";
  let stdout = "";
  proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
  proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`${script} did not exit within 60 s\n${stderr}`));
    }, 60_000);
    proc.once("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  return { code, stderr, stdout };
}

describe("boot under a role that cannot maintain the tables", () => {
  it.each([
    ["api", "src/api/serve.ts", { ARIADNE_API_TOKEN: "api-token-boot-test-0123456789", ARIADNE_API_PORT: "0", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
    ["worker", "src/worker/serve.ts", { ARIADNE_WORKER_HTTP_PORT: "0", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
    ["mcp", "src/api/mcp-serve.ts", { ARIADNE_TENANT: "local", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
  ])("%s refuses to start, exit 1, naming the role and the tables", async (which, script, env) => {
    const ran = await boot(script, env);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(
      new RegExp(`^ariadne ${which}: cannot start — role '.+' cannot VACUUM\\/ANALYZE: pages`, "m"),
    );
    expect(ran.stderr).not.toMatch(/listening|serving on/);
    expect(ran.stdout).toBe("");
  }, 90_000);
});

/** A local port nothing listens on: bind to 0, read it, close. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port bound");
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  return address.port;
}

describe("boot against a database that is not there", () => {
  it.each([
    ["api", "src/api/serve.ts", { ARIADNE_API_TOKEN: "api-token-boot-test-0123456789", ARIADNE_API_PORT: "0", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
    ["worker", "src/worker/serve.ts", { ARIADNE_WORKER_HTTP_PORT: "0", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
    ["mcp", "src/api/mcp-serve.ts", { ARIADNE_TENANT: "local", ARIADNE_ALLOWED_DOMAINS: "127.0.0.1" }],
  ])("%s says ECONNREFUSED in one cannot-start line", async (which, script, env) => {
    const url = new URL(role.url);
    url.hostname = "127.0.0.1";
    url.port = String(await closedPort());
    const ran = await boot(script, env, url.toString());
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(new RegExp(`^ariadne ${which}: cannot start — .*ECONNREFUSED`, "m"));
    expect(ran.stderr.split("\n").filter((l) => l.includes("cannot start"))).toHaveLength(1);
    expect(ran.stderr.trim().split("\n")).toHaveLength(1);
    expect(ran.stdout).toBe("");
  }, 90_000);
});

describe("boot refuses runs that cannot fit the pool (29f G2)", () => {
  it("api: ARIADNE_API_MAX_RUNS=50 exits 1 naming the variable and the pool", async () => {
    const ran = await boot("src/api/serve.ts", {
      ARIADNE_API_TOKEN: "api-token-boot-test-0123456789",
      ARIADNE_API_PORT: "0",
      ARIADNE_ALLOWED_DOMAINS: "127.0.0.1",
      ARIADNE_API_MAX_RUNS: "50",
    });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(/^ariadne api: cannot start — ARIADNE_API_MAX_RUNS \(50\) × 4 clients per run \+ 2 reserved = 202 exceeds ARIADNE_DB_POOL_MAX \(14\)/m);
    expect(ran.stdout).toBe("");
  }, 90_000);

  it("worker: ARIADNE_WORKER_CONCURRENCY=50 exits 1 naming the variable and the pool", async () => {
    const ran = await boot("src/worker/serve.ts", {
      ARIADNE_WORKER_HTTP_PORT: "0",
      ARIADNE_ALLOWED_DOMAINS: "127.0.0.1",
      ARIADNE_WORKER_CONCURRENCY: "50",
    });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(/^ariadne worker: cannot start — ARIADNE_WORKER_CONCURRENCY \(50\) × 4 clients per run \+ 2 reserved = 202 exceeds ARIADNE_DB_POOL_MAX \(14\)/m);
    expect(ran.stdout).toBe("");
  }, 90_000);
});
