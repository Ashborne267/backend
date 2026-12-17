import { z } from "zod";
import { accountSchema, hashSchema, type Observation } from "./model.js";
import type { PendingPointer } from "./controller.js";
export const recoveryRecordSchema = z
  .object({
    environment: z.enum(["local", "testnet"]),
    epoch: z.string().max(80),
    hash: hashSchema,
    intentHash: z.union([hashSchema, z.literal("")]),
    createdAt: z.iso.datetime(),
    owner: accountSchema.optional(),
    kind: z
      .enum(["exit", "deposit", "trustlines", "faucet", "restore"])
      .optional(),
    terminal: z.boolean().optional(),
    state: z
      .enum(["recorded", "pending", "unknown", "succeeded", "failed"])
      .optional(),
  })
  .strict()
  .refine(
    (v) => !v.terminal || v.state === "succeeded" || v.state === "failed",
  );
export type RecoveryRecord = z.infer<typeof recoveryRecordSchema>;
export type RecoveryEnvironment = RecoveryRecord["environment"];
export type RecoveryStorageStatus = "ok" | "empty" | "partial" | "blocked";
export interface RecoveryStorageDiagnostics {
  readonly status: RecoveryStorageStatus;
  readonly environment?: RecoveryEnvironment;
  readonly records: readonly RecoveryRecord[];
  readonly healthyCount: number;
  readonly unreadableCount: number;
  readonly blocked: boolean;
}
export interface RecoveryStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
export const recoveryKey = (p: Pick<PendingPointer, "environment" | "hash">) =>
  `mierkhat.pending.${p.environment}.${p.hash}`;
const terminalKey = (p: Pick<PendingPointer, "environment" | "hash">) =>
  `mierkhat.terminal.${p.environment}.${p.hash}`;
function parseStoredRecord(raw: string | null, key: string): RecoveryRecord | undefined {
  if (raw === null) return undefined;
  try {
    const result = recoveryRecordSchema.safeParse(JSON.parse(raw));
    return result.success &&
      (key === recoveryKey(result.data) ||
        (result.data.terminal && key === terminalKey(result.data)))
      ? result.data
      : undefined;
  } catch {
    return undefined;
  }
}
function storedRecord(storage: Pick<RecoveryStorage, "getItem">, key: string) {
  try {
    return parseStoredRecord(storage.getItem(key), key);
  } catch {
    return undefined;
  }
}
function keyPattern(environment?: RecoveryEnvironment): RegExp {
  return environment
    ? new RegExp(`^mierkhat\\.(pending|terminal)\\.${environment}\\.`)
    : /^mierkhat\.(pending|terminal)\./;
}
function scanRecoveryStorage(
  storage: Pick<RecoveryStorage, "length" | "key" | "getItem">,
  environment?: RecoveryEnvironment,
): RecoveryStorageDiagnostics {
  const records = new Map<string, RecoveryRecord>();
  const pattern = keyPattern(environment);
  let unreadableCount = 0;
  try {
    const count = storage.length;
    for (let n = 0; n < count; n++) {
      const key = storage.key(n);
      if (!key || !pattern.test(key)) continue;
      const raw = storage.getItem(key);
      const record = parseStoredRecord(raw, key);
      if (!record) {
        unreadableCount++;
        continue;
      }
      if (environment && record.environment !== environment) continue;
      const identity = recoveryKey(record),
        prior = records.get(identity);
      if (!prior?.terminal || (record.terminal && key === terminalKey(record)))
        records.set(identity, record);
    }
  } catch {
    /* Storage access can be denied without invalidating in-memory tracking. */
    return Object.freeze({
      status: "blocked",
      ...(environment ? { environment } : {}),
      records: Object.freeze([]),
      healthyCount: 0,
      unreadableCount: 0,
      blocked: true,
    });
  }
  const sorted = Object.freeze(
    [...records.values()]
      .sort(
        (a, b) =>
          Number(!!a.terminal) - Number(!!b.terminal) ||
          b.createdAt.localeCompare(a.createdAt),
      )
      .map((r) => Object.freeze({ ...r })),
  );
  const status: RecoveryStorageStatus =
    unreadableCount > 0 ? "partial" : sorted.length === 0 ? "empty" : "ok";
  return Object.freeze({
    status,
    ...(environment ? { environment } : {}),
    records: sorted,
    healthyCount: sorted.length,
    unreadableCount,
    blocked: false,
  });
}
export function diagnoseRecoveryStorage(
  storage: Pick<RecoveryStorage, "length" | "key" | "getItem">,
  environment?: RecoveryEnvironment,
): RecoveryStorageDiagnostics {
  return scanRecoveryStorage(storage, environment);
}
export function listRecoveryRecords(
  storage: Pick<RecoveryStorage, "length" | "key" | "getItem">,
  environment: RecoveryEnvironment,
): readonly RecoveryRecord[] {
  return scanRecoveryStorage(storage, environment).records;
}
export function readPendingRecords(
  storage: Pick<RecoveryStorage, "length" | "key" | "getItem">,
  environment?: RecoveryEnvironment,
): RecoveryRecord[] {
  return scanRecoveryStorage(storage, environment).records.map((r) => ({ ...r }));
}
export function rememberPending(
  pointer: PendingPointer | RecoveryRecord,
  storage: Pick<RecoveryStorage, "getItem" | "setItem">,
): boolean {
  const result = recoveryRecordSchema.safeParse(pointer);
  if (!result.success) return false;
  try {
    const completedKey = terminalKey(result.data);
    if (storedRecord(storage, completedKey)?.terminal) return true;
    const prior = storedRecord(storage, recoveryKey(result.data));
    // Promote legacy terminal records. Pending writers use a different key,
    // so a stale read in another tab cannot overwrite this terminal evidence.
    const record = prior?.terminal ? prior : result.data;
    const key = record.terminal ? completedKey : recoveryKey(record),
      json = JSON.stringify(record);
    storage.setItem(key, json);
    return storage.getItem(key) === json;
  } catch {
    return false;
  }
}
export function rememberObservation(
  pointer: PendingPointer,
  observation: Observation,
  storage: Pick<RecoveryStorage, "getItem" | "setItem">,
): boolean {
  if (pointer.hash !== observation.hash) return false;
  const record = recoveryRecordSchema.safeParse({
    ...pointer,
    state: observation.state,
    terminal:
      observation.state === "succeeded" || observation.state === "failed",
  });
  return record.success && rememberPending(record.data, storage);
}
