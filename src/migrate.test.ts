import { afterEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { runMigrations } from "./migrate.js";
import type { MigrationEvent } from "./store.js";

afterEach(() => vi.restoreAllMocks());

function fakePool(applied: Set<string>, failOn?: string): Pool {
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT 1 FROM schema_migrations")) {
        const version = String(params?.[0] ?? "");
        return { rowCount: applied.has(version) ? 1 : 0, rows: [] };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        applied.add(String(params?.[0] ?? ""));
        return { rowCount: 1, rows: [] };
      }
      if (
        failOn &&
        !sql.startsWith("SELECT pg_advisory") &&
        !sql.startsWith("CREATE TABLE") &&
        sql !== "BEGIN" &&
        sql !== "COMMIT" &&
        sql !== "ROLLBACK" &&
        sql.includes(failOn)
      ) {
        throw Object.assign(new Error("syntax error"), { code: "42601" });
      }
      return { rowCount: 0, rows: [] };
    }),
    release: vi.fn(),
  };
  return { connect: vi.fn(async () => client) } as unknown as Pool;
}

it("distinguishes newly applied migrations from already-applied ones as JSON lines", async () => {
  const applied = new Set<string>(["001_initial.sql"]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  const events = await runMigrations(fakePool(applied));
  expect(events.map((e) => [e.migrationId, e.status])).toEqual([
    ["001_initial.sql", "already_applied"],
    ["002_setup_jobs.sql", "applied"],
    ["003_restore_jobs.sql", "applied"],
    ["004_withdrawal_watches.sql", "applied"],
  ]);
  for (const event of events) {
    expect(event.event).toBe("migration");
    expect(event.durationMs).toBeGreaterThanOrEqual(0);
  }
  expect(log).toHaveBeenCalledTimes(4);
  expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual(events[0]);
});

it("emits a failed event with a bounded error code and stops on SQL failure", async () => {
  const applied = new Set<string>(["001_initial.sql"]);
  const events: MigrationEvent[] = [];

  await expect(
    runMigrations(fakePool(applied, "setup_jobs"), (e) =>
      events.push(e),
    ),
  ).rejects.toThrow("syntax error");

  expect(events.map((e) => [e.migrationId, e.status, e.errorCode])).toEqual([
    ["001_initial.sql", "already_applied", undefined],
    ["002_setup_jobs.sql", "applied", undefined],
    ["003_restore_jobs.sql", "failed", "42601"],
  ]);
  expect(events[2]!.durationMs).toBeGreaterThanOrEqual(0);
});
