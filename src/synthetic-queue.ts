import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import type { Environment, Observation } from "@mierkhat/sdk";
import type { Store } from "./store.js";

export type PendingQueueState = "recorded" | "pending" | "unknown";
export type TerminalQueueState = "succeeded" | "failed";
export type QueueState = PendingQueueState | TerminalQueueState;

export interface SyntheticQueueOptions {
  seed?: string;
  total: number;
  pendingCount?: number;
  environment?: Environment;
  epoch?: string;
  baseTimeMs?: number;
}

export interface SyntheticAttemptRecord {
  environment: Environment;
  txHash: string;
  epoch: string;
  signedEnvelopeDigest: string;
  owner: string;
  intentId: string;
  intentHash: string;
  state: QueueState;
  observation: Observation | null;
  nextCheckAt: Date;
  /** Synthetic non-XDR marker for non-terminal rows; benchmarks never need captured user bytes. */
  payloadMarker: string | null;
}

const PENDING_STATES: readonly PendingQueueState[] = [
  "recorded",
  "pending",
  "unknown",
];
const TERMINAL_STATES: readonly TerminalQueueState[] = ["succeeded", "failed"];

function sha256Bytes(input: string): Buffer {
  return createHash("sha256").update(input).digest();
}

function sha256Hex(input: string): string {
  return sha256Bytes(input).toString("hex");
}

/**
 * Generates deterministic batches of mixed pending and terminal attempt records
 * without using captured user transaction bytes, production config, or live wallets.
 */
export function buildSyntheticQueueBatch(
  options: SyntheticQueueOptions,
): SyntheticAttemptRecord[] {
  const {
    seed = "queue-benchmark-v1",
    total,
    pendingCount = Math.floor(total / 2),
    environment = "testnet",
    epoch = "synthetic-epoch",
    baseTimeMs = Date.UTC(2026, 0, 1),
  } = options;

  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError("total must be a non-negative integer");
  }
  if (
    !Number.isInteger(pendingCount) ||
    pendingCount < 0 ||
    pendingCount > total
  ) {
    throw new RangeError("pendingCount must be an integer between 0 and total");
  }

  const slots: boolean[] = Array.from(
    { length: total },
    (_, i) => i < pendingCount,
  );
  // Deterministic Fisher-Yates shuffle so pending and terminal rows are mixed.
  for (let i = slots.length - 1; i > 0; i--) {
    const j = sha256Bytes(`${seed}:shuffle:${i}`).readUInt32BE(0) % (i + 1);
    const tmp = slots[i]!;
    slots[i] = slots[j]!;
    slots[j] = tmp;
  }

  let pendingIndex = 0;
  let terminalIndex = 0;

  return slots.map((isPending, index) => {
    const txHash = sha256Hex(`${seed}:tx:${index}`);
    const owner = StrKey.encodeEd25519PublicKey(
      sha256Bytes(`${seed}:owner:${index}`),
    );
    const observedAt = new Date(baseTimeMs + index * 1000).toISOString();

    if (isPending) {
      const state = PENDING_STATES[pendingIndex % PENDING_STATES.length]!;
      pendingIndex++;
      const observation: Observation | null =
        state === "recorded"
          ? null
          : {
              hash: txHash,
              state,
              observedAt,
              provider: "synthetic-benchmark",
            };
      return {
        environment,
        txHash,
        epoch,
        signedEnvelopeDigest: sha256Hex(`${seed}:env:${index}`),
        owner,
        intentId: sha256Hex(`${seed}:intent:${index}`),
        intentHash: sha256Hex(`${seed}:ihash:${index}`),
        state,
        observation,
        // Stagger due timestamps in the past so Store.claim() orders deterministically.
        nextCheckAt: new Date(baseTimeMs - (total - index) * 100),
        payloadMarker: `synthetic-benchmark:${seed}:${index}`,
      };
    }

    const state = TERMINAL_STATES[terminalIndex % TERMINAL_STATES.length]!;
    terminalIndex++;
    const observation: Observation = {
      hash: txHash,
      state,
      ...(state === "succeeded"
        ? { ledger: 1000 + index }
        : { errorCode: "SyntheticTerminal" }),
      observedAt,
      provider: "synthetic-benchmark",
    };
    return {
      environment,
      txHash,
      epoch,
      signedEnvelopeDigest: sha256Hex(`${seed}:env:${index}`),
      owner,
      intentId: sha256Hex(`${seed}:intent:${index}`),
      intentHash: sha256Hex(`${seed}:ihash:${index}`),
      state,
      observation,
      nextCheckAt: new Date(baseTimeMs),
      payloadMarker: null,
    };
  });
}

/**
 * Inserts a synthetic queue batch into PostgreSQL for queue-claim latency benchmarks.
 */
export async function insertSyntheticQueueBatch(
  store: Store,
  batch: readonly SyntheticAttemptRecord[],
): Promise<{ inserted: number; pending: number; terminal: number }> {
  if (batch.length === 0) return { inserted: 0, pending: 0, terminal: 0 };

  const client = await store.pool.connect();
  let pending = 0;
  let terminal = 0;
  try {
    await client.query("BEGIN");
    for (const record of batch) {
      await client.query(
        `INSERT INTO attempts(environment,tx_hash,epoch,signed_envelope_digest,owner,intent_id,intent_hash,state,observation,next_check_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          record.environment,
          record.txHash,
          record.epoch,
          record.signedEnvelopeDigest,
          record.owner,
          record.intentId,
          record.intentHash,
          record.state,
          record.observation,
          record.nextCheckAt,
        ],
      );
      if (record.payloadMarker !== null) {
        pending++;
        await client.query(
          `INSERT INTO signed_payloads(environment,tx_hash,encrypted) VALUES($1,$2,$3)`,
          [
            record.environment,
            record.txHash,
            store.seal(
              record.payloadMarker,
              `${record.environment}:${record.txHash}`,
            ),
          ],
        );
      } else {
        terminal++;
      }
    }
    await client.query("COMMIT");
    return { inserted: batch.length, pending, terminal };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
