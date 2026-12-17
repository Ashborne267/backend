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

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "mierkhat-bench-"));
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const value = typeof address === "object" && address ? address.port : 0;
      s.close(() => resolve(value));
    });
  });
  const password = randomBytes(24).toString("hex");
  const postgres = new EmbeddedPostgres({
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
  const pool = trackPool(
    new Pool({
      host: "127.0.0.1",
      port,
      user: "postgres",
      password,
      database: "postgres",
      max: 5,
    }),
  );

  try {
    const store = new Store(pool, randomBytes(32));
    await store.migrate();

    const refIso = "2026-12-17T00:00:00.000Z";
    const result = await runDueWatchBenchmark(pool, refIso, {
      activeDue: 200,
      pausedFuture: 800,
      leased: 500,
      expired: 500,
    });

    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closePool(pool);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
