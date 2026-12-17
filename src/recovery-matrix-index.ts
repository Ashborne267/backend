/** Resumable stage index for recovery-matrix runs so interrupted runs restart without duplicate attempts. */

export const RECOVERY_MATRIX_CASE_IDS = [
  "http_response_lost_after_durable_admission",
  "independent_provider_concurrent_submit_and_workers",
  "rpc_response_lost_after_provider_acceptance",
  "sigkill_after_provider_acceptance_before_observation",
] as const;

export type RecoveryMatrixCaseId = (typeof RECOVERY_MATRIX_CASE_IDS)[number];

export interface StageIndexEntry {
  caseId: RecoveryMatrixCaseId;
  status: "pending" | "in_flight" | "completed";
  txHash?: string;
  signedEnvelopeDigest?: string;
  completedAt?: string;
}

export interface RecoveryMatrixStageIndex {
  schema: 1;
  updatedAt: string;
  completedCaseIds: RecoveryMatrixCaseId[];
  pendingCaseIds: RecoveryMatrixCaseId[];
  inFlightCaseId?: RecoveryMatrixCaseId;
  publicHashes: Partial<Record<RecoveryMatrixCaseId, string>>;
  cases: Record<RecoveryMatrixCaseId, StageIndexEntry>;
}

export function createStageIndex(
  caseIds: readonly RecoveryMatrixCaseId[] = RECOVERY_MATRIX_CASE_IDS,
  now = new Date().toISOString(),
): RecoveryMatrixStageIndex {
  const cases = {} as Record<RecoveryMatrixCaseId, StageIndexEntry>;
  for (const caseId of caseIds) {
    cases[caseId] = { caseId, status: "pending" };
  }
  return {
    schema: 1,
    updatedAt: now,
    completedCaseIds: [],
    pendingCaseIds: [...caseIds],
    publicHashes: {},
    cases,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadOrCreateStageIndex(
  raw: unknown,
  caseIds: readonly RecoveryMatrixCaseId[] = RECOVERY_MATRIX_CASE_IDS,
  now = new Date().toISOString(),
): RecoveryMatrixStageIndex {
  const base = createStageIndex(caseIds, now);
  if (!isRecord(raw)) {
    return base;
  }

  const candidate = isRecord(raw.stageIndex) ? raw.stageIndex : raw;
  const completedSet = new Set<RecoveryMatrixCaseId>();

  if (isRecord(candidate.cases)) {
    for (const caseId of caseIds) {
      const entry = candidate.cases[caseId];
      if (!isRecord(entry)) continue;
      const status = entry.status;
      const txHash = typeof entry.txHash === "string" ? entry.txHash : undefined;
      const signedEnvelopeDigest =
        typeof entry.signedEnvelopeDigest === "string"
          ? entry.signedEnvelopeDigest
          : undefined;
      const completedAt =
        typeof entry.completedAt === "string" ? entry.completedAt : undefined;

      if (status === "completed") {
        if (!txHash) {
          throw new Error(`Completed stage ${caseId} is missing txHash`);
        }
        completedSet.add(caseId);
        base.cases[caseId] = {
          caseId,
          status: "completed",
          txHash,
          ...(signedEnvelopeDigest ? { signedEnvelopeDigest } : {}),
          ...(completedAt ? { completedAt } : {}),
        };
        base.publicHashes[caseId] = txHash;
      } else if (status === "in_flight" && txHash) {
        base.cases[caseId] = {
          caseId,
          status: "in_flight",
          txHash,
          ...(signedEnvelopeDigest ? { signedEnvelopeDigest } : {}),
        };
        base.inFlightCaseId = caseId;
        base.publicHashes[caseId] = txHash;
      }
    }
  } else if (Array.isArray(raw.cases)) {
    for (const item of raw.cases) {
      if (!isRecord(item)) continue;
      const name = item.name;
      const hash = item.hash;
      if (
        typeof name === "string" &&
        (caseIds as readonly string[]).includes(name) &&
        typeof hash === "string"
      ) {
        const caseId = name as RecoveryMatrixCaseId;
        completedSet.add(caseId);
        base.cases[caseId] = {
          caseId,
          status: "completed",
          txHash: hash,
          ...(typeof item.signedEnvelopeDigest === "string"
            ? { signedEnvelopeDigest: item.signedEnvelopeDigest }
            : {}),
        };
        base.publicHashes[caseId] = hash;
      }
    }
  }

  base.completedCaseIds = caseIds.filter((id) => completedSet.has(id));
  base.pendingCaseIds = caseIds.filter((id) => !completedSet.has(id));
  return base;
}

export function shouldExecuteCase(
  index: RecoveryMatrixStageIndex,
  caseId: RecoveryMatrixCaseId,
): boolean {
  return !index.completedCaseIds.includes(caseId);
}

export function markStageInFlight(
  index: RecoveryMatrixStageIndex,
  caseId: RecoveryMatrixCaseId,
  txHash: string,
  signedEnvelopeDigest?: string,
  now = new Date().toISOString(),
): RecoveryMatrixStageIndex {
  if (!index.cases[caseId]) {
    throw new Error(`Unknown recovery-matrix case ID: ${caseId}`);
  }
  if (index.completedCaseIds.includes(caseId)) {
    throw new Error(`Cannot mark already completed case ${caseId} as in_flight`);
  }
  index.inFlightCaseId = caseId;
  index.updatedAt = now;
  index.publicHashes[caseId] = txHash;
  index.cases[caseId] = {
    caseId,
    status: "in_flight",
    txHash,
    ...(signedEnvelopeDigest ? { signedEnvelopeDigest } : {}),
  };
  return index;
}

export function markStageCompleted(
  index: RecoveryMatrixStageIndex,
  caseId: RecoveryMatrixCaseId,
  txHash: string,
  signedEnvelopeDigest?: string,
  now = new Date().toISOString(),
): RecoveryMatrixStageIndex {
  const existing = index.cases[caseId];
  if (!existing) {
    throw new Error(`Unknown recovery-matrix case ID: ${caseId}`);
  }
  if (existing.status === "completed" && existing.txHash && existing.txHash !== txHash) {
    throw new Error(
      `Stage ${caseId} already completed with hash ${existing.txHash}; refusing mismatch ${txHash}`,
    );
  }
  if (!index.completedCaseIds.includes(caseId)) {
    index.completedCaseIds.push(caseId);
  }
  index.pendingCaseIds = index.pendingCaseIds.filter((id) => id !== caseId);
  if (index.inFlightCaseId === caseId) {
    delete index.inFlightCaseId;
  }
  index.updatedAt = now;
  index.publicHashes[caseId] = txHash;
  index.cases[caseId] = {
    caseId,
    status: "completed",
    txHash,
    ...(signedEnvelopeDigest ? { signedEnvelopeDigest } : {}),
    completedAt: now,
  };
  return index;
}
