import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { runMigrations } from "../src/migrate.js";

let postgres: EmbeddedPostgres, pool: Pool, directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "mierkhat-migrate-"));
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
  pool = new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password,
    database: "postgres",
  });
});
afterAll(async () => {
  await pool?.end();
  await postgres?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function snapshot() {
  const rows = async (sql: string) => (await pool.query(sql)).rows;
  return {
    columns: await rows(
      "SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position",
    ),
    constraints: await rows(
      "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY conname",
    ),
    indexes: await rows(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname",
    ),
    history: await rows(
      "SELECT version,applied_at FROM schema_migrations ORDER BY version",
    ),
    data: await rows("SELECT * FROM setup_jobs ORDER BY tx_hash"),
  };
}

it("replays on a populated database without changing schema, history or rows", async () => {
  const first = await runMigrations(pool, () => {});
  expect(first.map((e) => e.status)).toEqual(first.map(() => "applied"));

  await pool.query(
    "INSERT INTO setup_jobs(tx_hash,owner,kind,epoch,signed_digest) VALUES($1,'synthetic-owner','restore','synthetic','synthetic')",
    ["a".repeat(64)],
  );
  const before = await snapshot();
  expect([...new Set(before.columns.map((c) => c.table_name))]).toEqual([
    "attempts",
    "reviews",
    "schema_migrations",
    "setup_jobs",
    "signed_payloads",
    "submission_keys",
    "withdrawal_notifications",
    "withdrawal_watches",
    "worker_leases",
  ]);
  expect(before.history.map((r) => r.version)).toEqual(
    first.map((e) => e.migrationId),
  );

  const second = await runMigrations(pool, () => {});
  expect(second.map((e) => [e.migrationId, e.status])).toEqual(
    first.map((e) => [e.migrationId, "already_applied"]),
  );
  expect(await snapshot()).toEqual(before);
});
