import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MierkhatError, type DeploymentBundle } from "@mierkhat/sdk";
import * as sdk from "@mierkhat/sdk";
import type { Pool } from "pg";
import type { Providers } from "./providers.js";
import {
  MAX_POLL_HINT_MS,
  MIN_POLL_HINT_MS,
  WatchService,
  capabilityHash,
  computeNextPollMs,
  type WatchEvaluationMetric,
  type WatchObservation,
} from "./watches.js";

afterEach(() => {
  vi.restoreAllMocks();
});

interface SyntheticWatchRow {
  id: string;
  capability_hash: string;
  owner: string;
  epoch: string;
  kind: "exit" | "migration";
  shares_raw: string;
  minimum_raw: string;
  movement_bps: number;
  created_at: Date;
  expires_at: Date;
  next_check_at: Date;
  lease_token: string | null;
  lease_until: Date | null;
  last_eligible: boolean;
  cycle: number;
  observation: WatchObservation | null;
}

interface SyntheticNotificationRow {
  id: string;
  watch_id: string;
  cycle: number;
  observation: WatchObservation;
  created_at: Date;
  seen_at: Date | null;
}

/** Minimal in-memory Pool stub implementing the WatchService SQL surface for unit tests. */
function createSyntheticWatchPool(rows: SyntheticWatchRow[] = []) {
  const notifications: SyntheticNotificationRow[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (
      normalized.startsWith("BEGIN") ||
      normalized === "COMMIT" ||
      normalized === "ROLLBACK" ||
      normalized.startsWith("SELECT pg_advisory_xact_lock")
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith("SELECT id,owner,epoch,kind")) {
      const [id, hash, nowIso] = params as [string, string, string];
      const nowMs = Date.parse(nowIso);
      const match = rows.find(
        (r) =>
          r.id === id &&
          r.capability_hash === hash &&
          r.expires_at.getTime() > nowMs,
      );
      if (!match) return { rows: [], rowCount: 0 };
      const { capability_hash: _cap, lease_token: _tok, ...publicFields } = match;
      return { rows: [publicFields], rowCount: 1 };
    }

    if (normalized.startsWith("SELECT id,observation,created_at,seen_at FROM withdrawal_notifications")) {
      const [watchId] = params as [string];
      const list = notifications
        .filter((n) => n.watch_id === watchId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, 20);
      return { rows: list, rowCount: list.length };
    }

    if (normalized.startsWith("UPDATE withdrawal_watches SET lease_token=$1")) {
      const [token, nowIso] = params as [string, string];
      const nowMs = Date.parse(nowIso);
      const due = rows
        .filter(
          (r) =>
            r.expires_at.getTime() > nowMs &&
            r.next_check_at.getTime() <= nowMs &&
            (r.lease_until === null || r.lease_until.getTime() < nowMs),
        )
        .sort((a, b) => a.next_check_at.getTime() - b.next_check_at.getTime())[0];
      if (!due) return { rows: [], rowCount: 0 };
      due.lease_token = token;
      due.lease_until = new Date(nowMs + 120_000);
      return { rows: [{ ...due }], rowCount: 1 };
    }

    if (normalized.startsWith("SELECT * FROM withdrawal_watches WHERE id=$1 AND lease_token=$2")) {
      const [id, lease, nowIso] = params as [string, string, string];
      const nowMs = Date.parse(nowIso);
      const match = rows.find(
        (r) =>
          r.id === id &&
          r.lease_token === lease &&
          r.lease_until !== null &&
          r.lease_until.getTime() > nowMs &&
          r.expires_at.getTime() > nowMs,
      );
      return { rows: match ? [{ ...match }] : [], rowCount: match ? 1 : 0 };
    }

    if (normalized.startsWith("UPDATE withdrawal_watches SET observation=$3")) {
      const [id, lease, observation, lastEligible, cycle, nowIso] = params as [
        string,
        string,
        WatchObservation,
        boolean,
        number,
        string,
      ];
      const nowMs = Date.parse(nowIso);
      const match = rows.find((r) => r.id === id && r.lease_token === lease);
      if (!match) return { rows: [], rowCount: 0 };
      match.observation = observation;
      match.last_eligible = lastEligible;
      match.cycle = cycle;
      match.next_check_at = new Date(nowMs + 60_000);
      match.lease_until = null;
      match.lease_token = null;
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("INSERT INTO withdrawal_notifications")) {
      const [id, watchId, cycle, observation] = params as [
        string,
        string,
        number,
        WatchObservation,
      ];
      if (!notifications.some((n) => n.watch_id === watchId && n.cycle === cycle)) {
        notifications.push({
          id,
          watch_id: watchId,
          cycle,
          observation,
          created_at: new Date(),
          seen_at: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("DELETE FROM withdrawal_watches WHERE expires_at<=$1")) {
      const [nowIso] = params as [string];
      const nowMs = Date.parse(nowIso);
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (row && row.expires_at.getTime() <= nowMs) {
          rows.splice(i, 1);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    throw new Error(`Unhandled synthetic SQL: ${normalized}`);
  };

  const pool = {
    query,
    connect: async () => ({
      query,
      release: () => {},
    }),
  } as unknown as Pool;

  return { pool, rows, notifications };
}

const SYNTHETIC_OWNER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function makeSyntheticBundle(
  overrides: Partial<DeploymentBundle> = {},
): DeploymentBundle {
  return {
    environment: "testnet",
    epoch: "epoch-synthetic-1",
    enabled: true,
    networkPassphrase: "Test SDF Network ; September 2015",
    guard: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    guardWasmHash: "0".repeat(64),
    profileHash: "1".repeat(64),
    profile: {} as DeploymentBundle["profile"],
    reviewed: true,
    ...overrides,
  } as DeploymentBundle;
}

function makeWatchRow(
  bundle: DeploymentBundle,
  key: string,
  overrides: Partial<SyntheticWatchRow> = {},
): SyntheticWatchRow {
  const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  return {
    id: randomUUID(),
    capability_hash: capabilityHash(key),
    owner: SYNTHETIC_OWNER,
    epoch: bundle.epoch,
    kind: bundle.migration ? "migration" : "exit",
    shares_raw: "100",
    minimum_raw: "100",
    movement_bps: 50,
    created_at: new Date(baseMs),
    expires_at: new Date(baseMs + 7 * 24 * 60 * 60 * 1000),
    next_check_at: new Date(baseMs),
    lease_token: null,
    lease_until: null,
    last_eligible: false,
    cycle: 0,
    observation: null,
    ...overrides,
  };
}

describe("WatchService unit behavior", () => {
  it("#64 bounds nextPollMs for active, paused/overdue, leased, and failed states", async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    expect(
      computeNextPollMs({ nextCheckAt: nowMs + 60_000, nowMs }),
    ).toBe(60_000);
    expect(
      computeNextPollMs({ nextCheckAt: nowMs - 300_000, nowMs }),
    ).toBe(MIN_POLL_HINT_MS);
    expect(
      computeNextPollMs({ nextCheckAt: nowMs + 86_400_000, nowMs }),
    ).toBe(MAX_POLL_HINT_MS);
    expect(
      computeNextPollMs({ nextCheckAt: "not-a-date", nowMs }),
    ).toBe(MIN_POLL_HINT_MS);

    const bundle = makeSyntheticBundle();
    const key = randomBytes(32).toString("hex");
    const pausedOverdue = makeWatchRow(bundle, key, {
      next_check_at: new Date(nowMs - 600_000),
      observation: {
        state: "unknown",
        checkedAt: new Date(nowMs - 660_000).toISOString(),
        reason: "ReadUnavailable",
      },
    });
    const pausedFarFuture = makeWatchRow(bundle, key, {
      next_check_at: new Date(nowMs + 3_600_000),
      observation: {
        state: "unknown",
        checkedAt: new Date(nowMs).toISOString(),
        reason: "ReadUnavailable",
      },
    });
    const { pool } = createSyntheticWatchPool([pausedOverdue, pausedFarFuture]);
    const service = new WatchService(
      pool,
      { run: vi.fn() } as unknown as Providers,
      [bundle],
      { now: () => nowMs },
    );

    const overdueRead = await service.read(pausedOverdue.id, key);
    const farFutureRead = await service.read(pausedFarFuture.id, key);
    expect(overdueRead?.nextPollMs).toBe(MIN_POLL_HINT_MS);
    expect(farFutureRead?.nextPollMs).toBe(MAX_POLL_HINT_MS);
    expect(JSON.stringify(overdueRead)).not.toContain(key);
    expect(JSON.stringify(overdueRead)).not.toContain(pausedOverdue.capability_hash);
  });

  it("#65 records evaluation duration by bounded condition kind without capability or wallet address", async () => {
    const exitBundle = makeSyntheticBundle({ epoch: "epoch-exit-1" });
    const migrationBundle = makeSyntheticBundle({
      epoch: "epoch-mig-1",
      migration: {
        destinationEpoch: "dest-1",
      } as unknown as DeploymentBundle["migration"],
    });

    const exitKey = randomBytes(32).toString("hex");
    const migKey = randomBytes(32).toString("hex");
    let clock = Date.UTC(2026, 5, 1, 12, 0, 0);

    const exitRow = makeWatchRow(exitBundle, exitKey, {
      kind: "exit",
      next_check_at: new Date(clock),
    });
    const migRow = makeWatchRow(migrationBundle, migKey, {
      kind: "migration",
      next_check_at: new Date(clock + 1),
    });

    vi.spyOn(sdk, "quoteExit").mockImplementation(async () => {
      clock += 25;
      return { receiveRaw: "120", ledger: 500 } as unknown as Awaited<
        ReturnType<typeof sdk.quoteExit>
      >;
    });
    vi.spyOn(sdk, "draftForQuote").mockReturnValue(
      {} as unknown as ReturnType<typeof sdk.draftForQuote>,
    );
    vi.spyOn(sdk, "quoteMigration").mockImplementation(async () => {
      clock += 40;
      return {
        destinationSharesRaw: "90",
        review: { preparedLedger: 501 },
        draft: { intent: { migration: {} } },
      } as unknown as Awaited<ReturnType<typeof sdk.quoteMigration>>;
    });
    vi.spyOn(sdk, "prepareExit").mockResolvedValue({
      preparedLedger: 502,
      expectedReceiveRaw: "120",
      expectedDestinationSharesRaw: "120",
    } as unknown as Awaited<ReturnType<typeof sdk.prepareExit>>);

    const { pool } = createSyntheticWatchPool([exitRow, migRow]);
    const emitted: WatchEvaluationMetric[] = [];
    const providers = {
      run: async (_env: string, fn: (s: unknown) => Promise<unknown>) => fn({}),
    } as unknown as Providers;
    const service = new WatchService(
      pool,
      providers,
      [exitBundle, migrationBundle],
      {
        now: () => clock,
        onEvaluationMetric: (m) => emitted.push(m),
      },
    );

    expect(await service.run()).toBe(true);
    expect(await service.run()).toBe(true);

    expect(emitted).toEqual([
      { kind: "exit", outcome: "met", durationMs: 25 },
      { kind: "migration", outcome: "unmet", durationMs: 40 },
    ]);
    const snapshot = service.getEvaluationMetrics();
    expect(snapshot.exit).toEqual({
      count: 1,
      totalDurationMs: 25,
      lastDurationMs: 25,
    });
    expect(snapshot.migration).toEqual({
      count: 1,
      totalDurationMs: 40,
      lastDurationMs: 40,
    });

    const serialized = JSON.stringify({ emitted, snapshot });
    expect(serialized).not.toContain(exitKey);
    expect(serialized).not.toContain(migKey);
    expect(serialized).not.toContain(exitRow.owner);
  });

  it("#66 enforces expiry before, at, and after the boundary with adjacent active watches", async () => {
    const bundle = makeSyntheticBundle();
    const boundaryMs = Date.UTC(2026, 5, 8, 12, 0, 0);
    const expiringKey = randomBytes(32).toString("hex");
    const adjacentKey = randomBytes(32).toString("hex");

    const expiring = makeWatchRow(bundle, expiringKey, {
      expires_at: new Date(boundaryMs),
      next_check_at: new Date(boundaryMs - 10_000),
    });
    const adjacentActive = makeWatchRow(bundle, adjacentKey, {
      expires_at: new Date(boundaryMs + 1_000),
      next_check_at: new Date(boundaryMs - 5_000),
    });
    const { pool, rows } = createSyntheticWatchPool([expiring, adjacentActive]);

    let clock = boundaryMs - 1;
    const service = new WatchService(
      pool,
      { run: vi.fn() } as unknown as Providers,
      [bundle],
      { now: () => clock },
    );

    // Before expiry: both watches are readable and neither is pruned.
    expect((await service.read(expiring.id, expiringKey))?.watch.id).toBe(expiring.id);
    expect((await service.read(adjacentActive.id, adjacentKey))?.watch.id).toBe(
      adjacentActive.id,
    );
    expect(await service.prune()).toBe(0);

    // At expiry (expires_at <= now): expiring watch is excluded and pruned; adjacent remains.
    clock = boundaryMs;
    expect(await service.read(expiring.id, expiringKey)).toBeUndefined();
    expect((await service.read(adjacentActive.id, adjacentKey))?.watch.id).toBe(
      adjacentActive.id,
    );
    const claimedAtBoundary = await service.claim();
    expect(claimedAtBoundary?.id).toBe(adjacentActive.id);
    expect(await service.prune()).toBe(1);
    expect(rows.map((r) => r.id)).toEqual([adjacentActive.id]);

    // After expiry: adjacent active watch remains readable.
    clock = boundaryMs + 500;
    expect(await service.read(expiring.id, expiringKey)).toBeUndefined();
    expect((await service.read(adjacentActive.id, adjacentKey))?.watch.id).toBe(
      adjacentActive.id,
    );
  });

  it("#67 reevaluates after a temporary upstream failure without fabricating a prior match", async () => {
    const exitBundle = makeSyntheticBundle({ epoch: "epoch-exit-retry" });
    const key = randomBytes(32).toString("hex");
    let clock = Date.UTC(2026, 5, 1, 12, 0, 0);

    const watch = makeWatchRow(exitBundle, key, {
      kind: "exit",
      next_check_at: new Date(clock),
    });
    const { pool, notifications } = createSyntheticWatchPool([watch]);

    let attempt = 0;
    vi.spyOn(sdk, "quoteExit").mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new MierkhatError("UpstreamUnavailable", "upstream.unavailable");
      }
      return { receiveRaw: "150", ledger: 777 } as unknown as Awaited<
        ReturnType<typeof sdk.quoteExit>
      >;
    });
    vi.spyOn(sdk, "draftForQuote").mockReturnValue(
      {} as unknown as ReturnType<typeof sdk.draftForQuote>,
    );
    vi.spyOn(sdk, "prepareExit").mockResolvedValue({
      preparedLedger: 778,
      expectedReceiveRaw: "150",
    } as unknown as Awaited<ReturnType<typeof sdk.prepareExit>>);

    const providers = {
      run: async (_env: string, fn: (s: unknown) => Promise<unknown>) => fn({}),
    } as unknown as Providers;
    const service = new WatchService(pool, providers, [exitBundle], {
      now: () => clock,
    });

    // Cycle 1: temporary upstream failure -> preserved as unknown, 0 notifications.
    expect(await service.run()).toBe(true);
    const afterFailure = await service.read(watch.id, key);
    expect(afterFailure?.watch.observation).toMatchObject({
      state: "unknown",
      reason: "UpstreamUnavailable",
    });
    expect(afterFailure?.notifications).toHaveLength(0);
    expect(afterFailure?.nextPollMs).toBe(60_000);

    // Cycle 2: advance past next_check_at -> succeeds -> 1 real notification, no prior match fabricated.
    clock += 60_000;
    expect(await service.run()).toBe(true);
    const afterRecovery = await service.read(watch.id, key);
    expect(afterRecovery?.watch.observation).toMatchObject({
      state: "met",
      reason: "FullFlowTested",
      estimatedRaw: "150",
    });
    expect(afterRecovery?.notifications).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.cycle).toBe(1);
    expect(JSON.stringify(afterRecovery)).not.toContain(key);
  });
});
