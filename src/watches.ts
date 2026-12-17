import { createHash, randomUUID } from "node:crypto";
import {
  quoteExit,
  quoteMigration,
  draftForQuote,
  prepareExit,
  MierkhatError,
  type DeploymentBundle,
} from "@mierkhat/sdk";
import type { Pool } from "pg";
import type { Providers } from "./providers.js";
export type WatchKind = "exit" | "migration";
export const MIN_POLL_HINT_MS = 5_000;
export const MAX_POLL_HINT_MS = 120_000;
export interface WatchInput {
  owner: string;
  epoch: string;
  kind: WatchKind;
  sharesRaw: string;
  minimumRaw: string;
  movementBps: number;
}
export interface WatchObservation {
  state: "met" | "unmet" | "unknown";
  checkedAt: string;
  reason: string;
  ledger?: number;
  estimatedRaw?: string;
  minimumRaw?: string;
}
export interface WatchSummary {
  total: number;
  counts: {
    pending: number;
    met: number;
    unmet: number;
    unknown: number;
  };
  expired: number;
  lastEvaluationAgeSeconds: number | null;
}
export interface WatchEvaluationMetric {
  kind: WatchKind;
  outcome: WatchObservation["state"];
  durationMs: number;
}
export interface WatchKindMetrics {
  count: number;
  totalDurationMs: number;
  lastDurationMs: number | null;
}
export type WatchMetricsSnapshot = Record<WatchKind, WatchKindMetrics>;
export interface WatchServiceOptions {
  now?: () => number;
  onEvaluationMetric?: (metric: WatchEvaluationMetric) => void;
}
export function computeNextPollMs(params: {
  nextCheckAt?: Date | string | number | null;
  leaseUntil?: Date | string | number | null;
  nowMs?: number;
}): number {
  const nowMs = params.nowMs ?? Date.now();
  const toMs = (value?: Date | string | number | null): number | null => {
    if (value === null || value === undefined) return null;
    const ms =
      value instanceof Date
        ? value.getTime()
        : typeof value === "number"
          ? value
          : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  };
  const nextCheckMs = toMs(params.nextCheckAt);
  const leaseUntilMs = toMs(params.leaseUntil);
  let targetDeltaMs = MIN_POLL_HINT_MS;
  if (nextCheckMs !== null && nextCheckMs > nowMs) {
    targetDeltaMs = nextCheckMs - nowMs;
  } else if (leaseUntilMs !== null && leaseUntilMs > nowMs) {
    targetDeltaMs = leaseUntilMs - nowMs;
  }
  return Math.min(
    MAX_POLL_HINT_MS,
    Math.max(MIN_POLL_HINT_MS, Math.round(targetDeltaMs)),
  );
}
export const capabilityHash = (key: string) =>
  createHash("sha256").update(key).digest("hex");
export class WatchService {
  private readonly now: () => number;
  private readonly onEvaluationMetric?: (metric: WatchEvaluationMetric) => void;
  private readonly metrics: WatchMetricsSnapshot = {
    exit: { count: 0, totalDurationMs: 0, lastDurationMs: null },
    migration: { count: 0, totalDurationMs: 0, lastDurationMs: null },
  };
  constructor(
    public pool: Pool,
    private providers: Providers,
    private bundles: DeploymentBundle[],
    options: WatchServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.onEvaluationMetric = options.onEvaluationMetric;
  }
  private currentIso(): string {
    return new Date(this.now()).toISOString();
  }
  getEvaluationMetrics(): WatchMetricsSnapshot {
    return {
      exit: { ...this.metrics.exit },
      migration: { ...this.metrics.migration },
    };
  }
  private recordEvaluationMetric(
    kind: WatchKind,
    outcome: WatchObservation["state"],
    durationMs: number,
  ) {
    const safeDuration = Number.isFinite(durationMs)
      ? Math.max(0, durationMs)
      : 0;
    const entry = this.metrics[kind];
    entry.count += 1;
    entry.totalDurationMs += safeDuration;
    entry.lastDurationMs = safeDuration;
    this.onEvaluationMetric?.({ kind, outcome, durationMs: safeDuration });
  }
  async create(input: WatchInput, key: string) {
    const b = this.bundles.find((b) => b.epoch === input.epoch);
    if (!b || !!b.migration !== (input.kind === "migration"))
      throw new MierkhatError("WatchRoute", "route.unsupported");
    const id = randomUUID();
    const nowIso = this.currentIso();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      // All API instances share this quota. Take a fresh snapshot only after
      // obtaining admission, rather than racing count-and-insert statements.
      await client.query("SELECT pg_advisory_xact_lock(742814)");
      const result = await client.query(
      `INSERT INTO withdrawal_watches(id,capability_hash,owner,epoch,kind,shares_raw,minimum_raw,movement_bps,created_at,expires_at,next_check_at)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$9::timestamptz+interval '7 days',$9::timestamptz
      WHERE (SELECT count(*) FROM withdrawal_watches WHERE expires_at>$9::timestamptz)<1000 RETURNING id,expires_at`,
      [
        id,
        capabilityHash(key),
        input.owner,
        input.epoch,
        input.kind,
        input.sharesRaw,
        input.minimumRaw,
        input.movementBps,
        nowIso,
      ],
    );
      if (!result.rowCount) throw Error("WatchCapacity");
      await client.query("COMMIT");
      return { id, expiresAt: result.rows[0].expires_at };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async read(id: string, key: string) {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const row = (
      await this.pool.query(
        `SELECT id,owner,epoch,kind,shares_raw,minimum_raw,movement_bps,created_at,expires_at,observation,next_check_at,lease_until
      FROM withdrawal_watches WHERE id=$1 AND capability_hash=$2 AND expires_at>$3::timestamptz`,
        [id, capabilityHash(key), nowIso],
      )
    ).rows[0];
    if (!row) return;
    const { next_check_at, lease_until, ...watch } = row;
    const notifications = (
      await this.pool.query(
        `SELECT id,observation,created_at,seen_at FROM withdrawal_notifications WHERE watch_id=$1 ORDER BY created_at DESC LIMIT 20`,
        [id],
      )
    ).rows;
    const nextPollMs = computeNextPollMs({
      nextCheckAt: next_check_at,
      leaseUntil: lease_until,
      nowMs,
    });
    return { watch, notifications, nextPollMs };
  }
  async remove(id: string, key: string) {
    return !!(
      await this.pool.query(
        "DELETE FROM withdrawal_watches WHERE id=$1 AND capability_hash=$2",
        [id, capabilityHash(key)],
      )
    ).rowCount;
  }
  async seen(id: string, key: string, notification: string) {
    return !!(
      await this.pool.query(
        `UPDATE withdrawal_notifications n SET seen_at=COALESCE(seen_at,now()) FROM withdrawal_watches w
      WHERE n.watch_id=w.id AND w.id=$1 AND w.capability_hash=$2 AND n.id=$3`,
        [id, capabilityHash(key), notification],
      )
    ).rowCount;
  }
  async rearm(id: string, key: string) {
    const nowIso = this.currentIso();
    return !!(
      await this.pool.query(
        `UPDATE withdrawal_watches SET last_eligible=false,next_check_at=$3::timestamptz
    WHERE id=$1 AND capability_hash=$2 AND expires_at>$3::timestamptz AND (lease_until IS NULL OR lease_until<$3::timestamptz)`,
        [id, capabilityHash(key), nowIso],
      )
    ).rowCount;
  }
  async claim() {
    const token = randomUUID();
    const nowIso = this.currentIso();
    return (
      await this.pool.query(
        `UPDATE withdrawal_watches SET lease_token=$1,lease_until=$2::timestamptz+interval '120 seconds'
      WHERE id=(SELECT id FROM withdrawal_watches WHERE expires_at>$2::timestamptz AND next_check_at<=$2::timestamptz
        AND (lease_until IS NULL OR lease_until<$2::timestamptz) ORDER BY next_check_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`,
        [token, nowIso],
      )
    ).rows[0];
  }
  async record(id: string, lease: string, observation: WatchObservation) {
    const nowIso = this.currentIso();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = (
        await client.query(
          `SELECT * FROM withdrawal_watches WHERE id=$1 AND lease_token=$2 AND lease_until>$3::timestamptz AND expires_at>$3::timestamptz FOR UPDATE`,
          [id, lease, nowIso],
        )
      ).rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return false;
      }
      const notify = observation.state === "met" && !row.last_eligible;
      const cycle = Number(row.cycle) + (notify ? 1 : 0);
      await client.query(
        `UPDATE withdrawal_watches SET observation=$3,last_eligible=$4,cycle=$5,
        next_check_at=$6::timestamptz+interval '60 seconds',lease_until=NULL,lease_token=NULL WHERE id=$1 AND lease_token=$2`,
        [
          id,
          lease,
          observation,
          observation.state === "unknown"
            ? row.last_eligible
            : observation.state === "met",
          cycle,
          nowIso,
        ],
      );
      if (notify)
        await client.query(
          `INSERT INTO withdrawal_notifications(id,watch_id,cycle,observation) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [randomUUID(), id, cycle, observation],
        );
      await client.query("COMMIT");
      return true;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  async run() {
    const row = await this.claim();
    if (!row) return false;
    const startedAt = this.now();
    const kind: WatchKind = row.kind === "migration" ? "migration" : "exit";
    let observation: WatchObservation;
    try {
      const b = this.bundles.find((b) => b.epoch === row.epoch);
      if (!b) throw new MierkhatError("WatchRoute", "route.unsupported");
      observation = await this.providers.run(b.environment, async (s) => {
        if (row.kind === "migration") {
          const quote = await quoteMigration(
            b,
            s,
            row.owner,
            row.shares_raw,
            row.movement_bps,
          );
          if (BigInt(quote.destinationSharesRaw) < BigInt(row.minimum_raw))
            return {
              state: "unmet",
              checkedAt: this.currentIso(),
              reason: "BelowMinimum",
              ledger: quote.review.preparedLedger,
              estimatedRaw: quote.destinationSharesRaw,
            };
          quote.draft.intent.migration!.min_destination_shares =
            row.minimum_raw;
          const r = await prepareExit(quote.draft, b, s);
          return {
            state: "met",
            checkedAt: this.currentIso(),
            reason: "FullFlowTested",
            ledger: r.preparedLedger,
            estimatedRaw: r.expectedDestinationSharesRaw,
            minimumRaw: row.minimum_raw,
          };
        }
        const q = await quoteExit(b, s, row.owner, row.shares_raw);
        if (BigInt(q.receiveRaw) < BigInt(row.minimum_raw))
          return {
            state: "unmet",
            checkedAt: this.currentIso(),
            reason: "BelowMinimum",
            ledger: q.ledger,
            estimatedRaw: q.receiveRaw,
          };
        const d = draftForQuote(
          b,
          row.owner,
          q,
          row.movement_bps,
          row.minimum_raw,
        );
        const r = await prepareExit(d, b, s);
        return {
          state: "met",
          checkedAt: this.currentIso(),
          reason: "FullFlowTested",
          ledger: r.preparedLedger,
          estimatedRaw: r.expectedReceiveRaw,
          minimumRaw: row.minimum_raw,
        };
      });
    } catch (e) {
      const code = e instanceof MierkhatError ? e.code : "ReadUnavailable";
      observation = {
        state: code === "SimulationRejected" ? "unmet" : "unknown",
        checkedAt: this.currentIso(),
        reason: code,
      };
    }
    const durationMs = Math.max(0, this.now() - startedAt);
    this.recordEvaluationMetric(kind, observation.state, durationMs);
    await this.record(row.id, row.lease_token, observation);
    return true;
  }
  /** Return read-only aggregate watch counts and last evaluation age without identifiers, amounts, or capabilities. */
  async summary(now = new Date()): Promise<WatchSummary> {
    const row = (
      await this.pool.query(
        `SELECT
          count(*) FILTER (WHERE expires_at > $1)::int AS total,
          count(*) FILTER (WHERE expires_at > $1 AND observation IS NULL)::int AS pending,
          count(*) FILTER (WHERE expires_at > $1 AND observation->>'state' = 'met')::int AS met,
          count(*) FILTER (WHERE expires_at > $1 AND observation->>'state' = 'unmet')::int AS unmet,
          count(*) FILTER (WHERE expires_at > $1 AND observation->>'state' = 'unknown')::int AS unknown,
          count(*) FILTER (WHERE expires_at <= $1)::int AS expired,
          MAX((observation->>'checkedAt')::timestamptz) FILTER (WHERE expires_at > $1 AND observation ? 'checkedAt') AS last_checked_at
        FROM withdrawal_watches`,
        [now],
      )
    ).rows[0];
    const lastEvaluationAgeSeconds = row.last_checked_at
      ? Math.max(
          0,
          Math.floor(
            (now.getTime() - new Date(row.last_checked_at).getTime()) / 1000,
          ),
        )
      : null;
    return {
      total: row.total,
      counts: {
        pending: row.pending,
        met: row.met,
        unmet: row.unmet,
        unknown: row.unknown,
      },
      expired: row.expired,
      lastEvaluationAgeSeconds,
    };
  }
  async prune() {
    const res = await this.pool.query(
      "DELETE FROM withdrawal_watches WHERE expires_at<=$1::timestamptz",
      [this.currentIso()],
    );
    return res.rowCount ?? 0;
  }
}
