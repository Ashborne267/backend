import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadinessTimeout, waitForReady } from "./db-readiness.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("reports progress and then success", async () => {
  const lines: string[] = [];
  const done = waitForReady(
    () => new Promise((resolve) => setTimeout(resolve, 12_000)),
    { report: (line) => lines.push(line) },
  );
  await vi.advanceTimersByTimeAsync(12_000);
  await done;
  expect(lines).toEqual([
    "Waiting for PostgreSQL: 5.0s elapsed",
    "Waiting for PostgreSQL: 10.0s elapsed",
    "PostgreSQL ready after 12.0s",
  ]);
});

it("gives up at the timeout and stops reporting", async () => {
  const lines: string[] = [];
  const failed = expect(
    waitForReady(() => new Promise(() => {}), {
      timeoutMs: 8_000,
      report: (line) => lines.push(line),
    }),
  ).rejects.toBeInstanceOf(ReadinessTimeout);
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  expect(lines).toEqual([
    "Waiting for PostgreSQL: 5.0s elapsed",
    "PostgreSQL not ready after 8.0s",
  ]);
});
