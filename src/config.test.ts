import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseStartupConfig } from "./config.js";

const VALID_BASE_ENV = {
  DATABASE_URL: "postgresql://mierkhat:local-test@127.0.0.1:5432/mierkhat",
  PAYLOAD_KEY: "0".repeat(64),
};

describe("parseStartupConfig", () => {
  it("uses expected defaults when optional values are omitted or empty", () => {
    const config = parseStartupConfig({
      ...VALID_BASE_ENV,
      WORKERS_ENABLED: "",
      VERCEL: "",
      PORT: "",
      WORKER_INTERVAL_MS: "",
      PRUNE_INTERVAL_MS: "",
      PG_CONNECTION_TIMEOUT_MS: "",
      PG_STATEMENT_TIMEOUT_MS: "",
    });
    expect(config.hosted).toBe(false);
    expect(config.workersEnabled).toBe(true);
    expect(config.port).toBe(3001);
    expect(config.host).toBe("127.0.0.1");
    expect(config.workerIntervalMs).toBe(1000);
    expect(config.pruneIntervalMs).toBe(60_000);
    expect(config.pgConnectionTimeoutMs).toBe(5000);
    expect(config.pgStatementTimeoutMs).toBe(10_000);
  });

  it("parses valid optional booleans and durations", () => {
    const config = parseStartupConfig({
      ...VALID_BASE_ENV,
      VERCEL: "true",
      WORKERS_ENABLED: "0",
      PORT: "4000",
      WORKER_INTERVAL_MS: "2500ms",
      PRUNE_INTERVAL_MS: "2m",
      PG_CONNECTION_TIMEOUT_MS: "3s",
      PG_STATEMENT_TIMEOUT_MS: "15000",
    });
    expect(config.hosted).toBe(true);
    expect(config.workersEnabled).toBe(false);
    expect(config.port).toBe(4000);
    expect(config.workerIntervalMs).toBe(2500);
    expect(config.pruneIntervalMs).toBe(120_000);
    expect(config.pgConnectionTimeoutMs).toBe(3000);
    expect(config.pgStatementTimeoutMs).toBe(15_000);
  });

  it.each([
    ["WORKERS_ENABLED", "maybe-sensitive-bool"],
    ["VERCEL", "yes-sensitive-flag"],
  ])(
    "rejects malformed optional boolean %s without echoing its value",
    (name, badValue) => {
      let caught: Error | undefined;
      try {
        parseStartupConfig({ ...VALID_BASE_ENV, [name]: badValue });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toContain(name);
      expect(caught?.message).not.toContain(badValue);
    },
  );

  it.each([
    ["WORKER_INTERVAL_MS", "not-a-duration-secret"],
    ["PRUNE_INTERVAL_MS", "-500"],
    ["PG_CONNECTION_TIMEOUT_MS", "0"],
    ["PG_STATEMENT_TIMEOUT_MS", "10hours"],
    ["PORT", "invalid-port-99999"],
  ])(
    "rejects malformed optional duration or port %s without echoing its value",
    (name, badValue) => {
      let caught: Error | undefined;
      try {
        parseStartupConfig({ ...VALID_BASE_ENV, [name]: badValue });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toContain(name);
      expect(caught?.message).not.toContain(badValue);
    },
  );

  it.each([
    ["WORKERS_ENABLED", "bad-boolean-value"],
    ["WORKER_INTERVAL_MS", "bad-duration-value"],
  ])(
    "fails local server startup for malformed %s and reports only the variable name",
    (name, badValue) => {
      const serverEntry = resolve(import.meta.dirname, "server.ts");
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", serverEntry],
        {
          env: {
            PATH: process.env.PATH,
            ...VALID_BASE_ENV,
            [name]: badValue,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(name);
      expect(result.stderr).not.toContain(badValue);
    },
    35_000,
  );
});
