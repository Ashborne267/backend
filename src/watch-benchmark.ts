import type { Pool } from "pg";

export interface WatchQueueProfile {
  activeDue: number;
  pausedFuture: number;
  leased: number;
  expired: number;
}

export interface PlanSummary {
  selectedId: string | null;
  scanNodeType: string | null;
  indexName: string | null;
  rowsRemovedByFilter: number;
  sharedHitBlocks: number;
  executionTimeMs: number;
}

export interface BenchmarkComparison {
  profile: WatchQueueProfile;
  expectedEarliestDueId: string;
  baseline: PlanSummary;
  candidate: PlanSummary;
}

export const DUE_WATCH_SELECTION_SQL = `
  SELECT id
  FROM withdrawal_watches
  WHERE expires_at > $1::timestamptz
    AND next_check_at <= $1::timestamptz
    AND (lease_until IS NULL OR lease_until < $1::timestamptz)
  ORDER BY next_check_at
  FOR UPDATE SKIP LOCKED
  LIMIT 1
`;

export const CANDIDATE_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS withdrawal_watches_due_covering
  ON withdrawal_watches (next_check_at, expires_at, lease_until)
`;

export const DROP_CANDIDATE_INDEX_SQL = `
  DROP INDEX IF EXISTS withdrawal_watches_due_covering
`;

export const EARLIEST_DUE_WATCH_ID = "00000000-0000-4000-8000-000000000001";

/**
 * Seeds synthetic active, paused (future-scheduled), leased, and expired
 * watches around `refIso`, placing expired and leased rows earlier in
 * `next_check_at` order so due-watch selection must skip non-due entries.
 */
export async function seedSyntheticWatches(
  pool: Pool,
  refIso: string,
  profile: WatchQueueProfile,
): Promise<void> {
  const capHash = "0".repeat(64);
  const owner = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const epoch = "fixture-epoch";

  // 1. Expired watches with oldest next_check_at (must be skipped)
  if (profile.expired > 0) {
    await pool.query(
      `INSERT INTO withdrawal_watches (
         id, capability_hash, owner, epoch, kind, shares_raw, minimum_raw,
         movement_bps, expires_at, next_check_at, lease_until
       )
       SELECT
         gen_random_uuid(), $2, $3, $4, 'exit', '1000', '100', 50,
         $1::timestamptz - interval '1 hour',
         $1::timestamptz - interval '10 hours' + (n * interval '1 millisecond'),
         NULL
       FROM generate_series(1, $5) AS n`,
      [refIso, capHash, owner, epoch, profile.expired],
    );
  }

  // 2. Currently leased watches with old next_check_at (must be skipped)
  if (profile.leased > 0) {
    await pool.query(
      `INSERT INTO withdrawal_watches (
         id, capability_hash, owner, epoch, kind, shares_raw, minimum_raw,
         movement_bps, expires_at, next_check_at, lease_until
       )
       SELECT
         gen_random_uuid(), $2, $3, $4, 'exit', '1000', '100', 50,
         $1::timestamptz + interval '6 days',
         $1::timestamptz - interval '5 hours' + (n * interval '1 millisecond'),
         $1::timestamptz + interval '2 minutes'
       FROM generate_series(1, $5) AS n`,
      [refIso, capHash, owner, epoch, profile.leased],
    );
  }

  // 3. Active due watches, starting with the deterministic earliest due ID
  if (profile.activeDue > 0) {
    await pool.query(
      `INSERT INTO withdrawal_watches (
         id, capability_hash, owner, epoch, kind, shares_raw, minimum_raw,
         movement_bps, expires_at, next_check_at, lease_until
       )
       SELECT
         CASE WHEN n = 1 THEN $6::uuid ELSE gen_random_uuid() END,
         $2, $3, $4, 'exit', '1000', '100', 50,
         $1::timestamptz + interval '6 days',
         $1::timestamptz - interval '1 hour' + (n * interval '1 millisecond'),
         NULL
       FROM generate_series(1, $5) AS n`,
      [refIso, capHash, owner, epoch, profile.activeDue, EARLIEST_DUE_WATCH_ID],
    );
  }

  // 4. Paused / deferred watches scheduled in the future
  if (profile.pausedFuture > 0) {
    await pool.query(
      `INSERT INTO withdrawal_watches (
         id, capability_hash, owner, epoch, kind, shares_raw, minimum_raw,
         movement_bps, expires_at, next_check_at, lease_until
       )
       SELECT
         gen_random_uuid(), $2, $3, $4, 'exit', '1000', '100', 50,
         $1::timestamptz + interval '6 days',
         $1::timestamptz + interval '1 hour' + (n * interval '1 millisecond'),
         NULL
       FROM generate_series(1, $5) AS n`,
      [refIso, capHash, owner, epoch, profile.pausedFuture],
    );
  }

  await pool.query("ANALYZE withdrawal_watches");
}

interface ExplainNode {
  "Node Type"?: string;
  "Index Name"?: string;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  Plans?: ExplainNode[];
}

function collectPlanMetrics(node: ExplainNode): {
  scanNodeType: string | null;
  indexName: string | null;
  rowsRemovedByFilter: number;
} {
  let scanNodeType: string | null = null;
  let indexName: string | null = null;
  let rowsRemovedByFilter = node["Rows Removed by Filter"] ?? 0;

  if (node["Index Name"]) {
    scanNodeType = node["Node Type"] ?? null;
    indexName = node["Index Name"];
  } else if (node["Node Type"] === "Seq Scan") {
    scanNodeType = "Seq Scan";
  }

  for (const child of node.Plans ?? []) {
    const sub = collectPlanMetrics(child);
    rowsRemovedByFilter += sub.rowsRemovedByFilter;
    if (!indexName && sub.indexName) {
      scanNodeType = sub.scanNodeType;
      indexName = sub.indexName;
    } else if (!scanNodeType && sub.scanNodeType) {
      scanNodeType = sub.scanNodeType;
    }
  }

  return { scanNodeType, indexName, rowsRemovedByFilter };
}

export async function explainDueWatchPlan(
  pool: Pool,
  refIso: string,
): Promise<PlanSummary> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query<{ id: string }>(DUE_WATCH_SELECTION_SQL, [
      refIso,
    ]);
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    const explainRes = await client.query<{
      "QUERY PLAN": Array<{
        Plan: ExplainNode;
        "Execution Time": number;
      }>;
    }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${DUE_WATCH_SELECTION_SQL}`, [
      refIso,
    ]);
    await client.query("ROLLBACK");

    const top = explainRes.rows[0]!["QUERY PLAN"][0]!;
    const metrics = collectPlanMetrics(top.Plan);

    return {
      selectedId: selected.rows[0]?.id ?? null,
      scanNodeType: metrics.scanNodeType,
      indexName: metrics.indexName,
      rowsRemovedByFilter: metrics.rowsRemovedByFilter,
      sharedHitBlocks: top.Plan["Shared Hit Blocks"] ?? 0,
      executionTimeMs: top["Execution Time"],
    };
  } finally {
    client.release();
  }
}

export async function runDueWatchBenchmark(
  pool: Pool,
  refIso: string,
  profile: WatchQueueProfile,
): Promise<BenchmarkComparison> {
  await seedSyntheticWatches(pool, refIso, profile);
  await pool.query(DROP_CANDIDATE_INDEX_SQL);
  const baseline = await explainDueWatchPlan(pool, refIso);

  try {
    await pool.query("DROP INDEX IF EXISTS withdrawal_watches_due");
    await pool.query(CANDIDATE_INDEX_SQL);
    await pool.query("ANALYZE withdrawal_watches");
    const candidate = await explainDueWatchPlan(pool, refIso);

    return {
      profile,
      expectedEarliestDueId: EARLIEST_DUE_WATCH_ID,
      baseline,
      candidate,
    };
  } finally {
    await pool.query(DROP_CANDIDATE_INDEX_SQL);
    await pool.query(
      "CREATE INDEX IF NOT EXISTS withdrawal_watches_due ON withdrawal_watches(next_check_at)",
    );
  }
}
