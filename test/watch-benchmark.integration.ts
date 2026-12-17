import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { Store } from "../src/store.js";
import { closePool, trackPool } from "../src/close-pool.js";
import { runDueWatchBenchmark } from "../src/watch-benchmark.js";
import fixture from "./fixtures/due-watch-plans.json" with { type: "json" };

let postgres: EmbeddedPostgres;
let pool: Pool;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "mierkhat-watch-bench-"));
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const value = typeof address === "object" && address ? address.port : 0;
      s.close(() => resolve(value));
    });
  });
  const password = randomBytes(24).toString("hex");
  postgres = new EmbeddedPostgres({
    databaseDir: directory,
    port,
    user: "postgres",
    password,
    persistent: false,
    initdbFlags: ["--locale=C", "--lc-messages=C"],
    onLog: () => {},
    onError: () => {},
    postgresFlags: ["-h", "127.0.0.1"],
  });
  await postgres.initialise();
  await postgres.start();
  pool = trackPool(
    new Pool({
      host: "127.0.0.1",
      port,
      user: "postgres",
      password,
      database: "postgres",
      max: 5,
    }),
  );
  const store = new Store(pool, randomBytes(32));
  await store.migrate();
});

afterAll(async () => {
  if (pool) await closePool(pool);
  await postgres?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("due-watch selection benchmark regression", () => {
  it("compares baseline and candidate plans on synthetic active and paused watches against the recorded fixture", async () => {
    const result = await runDueWatchBenchmark(
      pool,
      fixture.referenceTimestamp,
      fixture.profile,
    );

    expect(result.baseline.selectedId).toBe(fixture.expectedEarliestDueId);
    expect(result.candidate.selectedId).toBe(fixture.expectedEarliestDueId);

    expect(result.baseline.scanNodeType).toBe(fixture.baseline.scanNodeType);
    expect(result.baseline.indexName).toBe(fixture.baseline.indexName);
    expect(result.baseline.rowsRemovedByFilter).toBe(
      fixture.baseline.rowsRemovedByFilter,
    );

    expect(result.candidate.scanNodeType).toBe(fixture.candidate.scanNodeType);
    expect(result.candidate.indexName).toBe(fixture.candidate.indexName);
    expect(result.candidate.rowsRemovedByFilter).toBe(
      fixture.candidate.rowsRemovedByFilter,
    );
    expect(result.candidate.rowsRemovedByFilter).toBeLessThan(
      result.baseline.rowsRemovedByFilter,
    );
    expect(result.candidate.sharedHitBlocks).toBeLessThan(
      result.baseline.sharedHitBlocks,
    );
  });
});
