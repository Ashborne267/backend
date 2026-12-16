import { writeFile } from "node:fs/promises";
import type { Observation } from "./model.js";
import { assert } from "./policy.js";

export type ArchiveProviderStatus = "found" | "absent" | "unreachable";

export type ArchiveInconclusiveReason =
  | "provider_unreachable"
  | "absent_ledger_key"
  | "rpc_still_retains_entry"
  | "archive_policy_mismatch";

export interface ArchiveObservationSample {
  network: string;
  hash: string;
  createdAt?: string;
  rpcStatus: string;
  provider: string;
  providerStatus: ArchiveProviderStatus;
  providerError?: string;
  observation?: Observation;
}

export interface ArchiveEvidenceReport {
  checkedAt: string;
  network: string;
  hash: string;
  createdAt?: string;
  rpcStatus: string;
  provider: string;
  providerStatus: ArchiveProviderStatus;
  providerError?: string;
  outcome: "confirmed_archival_evidence" | "inconclusive";
  inconclusiveReason?: ArchiveInconclusiveReason;
  publishable: boolean;
  observation?: Observation;
  assertions: {
    actualHistoricalTestnetTransaction: boolean;
    outsideRpcRetention: boolean;
    hashAndResultXdrVerified: boolean;
    noInventedGuardReceipt: boolean;
  };
}

/**
 * Evaluate an archive observation sample, explicitly distinguishing an unreachable
 * provider from an absent ledger key and marking non-confirmed samples inconclusive.
 */
export function evaluateArchiveObservation(
  sample: ArchiveObservationSample,
  checkedAt = new Date().toISOString(),
): ArchiveEvidenceReport {
  const base = {
    checkedAt,
    network: sample.network,
    hash: sample.hash,
    ...(sample.createdAt !== undefined ? { createdAt: sample.createdAt } : {}),
    rpcStatus: sample.rpcStatus,
    provider: sample.provider,
    providerStatus: sample.providerStatus,
    ...(sample.providerError ? { providerError: sample.providerError } : {}),
    ...(sample.observation ? { observation: sample.observation } : {}),
  };

  if (sample.rpcStatus === "UNREACHABLE" || sample.providerStatus === "unreachable") {
    return {
      ...base,
      outcome: "inconclusive",
      inconclusiveReason: "provider_unreachable",
      publishable: false,
      assertions: {
        actualHistoricalTestnetTransaction: false,
        outsideRpcRetention: false,
        hashAndResultXdrVerified: false,
        noInventedGuardReceipt: !sample.observation?.receipt,
      },
    };
  }

  if (sample.rpcStatus !== "NOT_FOUND") {
    return {
      ...base,
      outcome: "inconclusive",
      inconclusiveReason: "rpc_still_retains_entry",
      publishable: false,
      assertions: {
        actualHistoricalTestnetTransaction: false,
        outsideRpcRetention: false,
        hashAndResultXdrVerified: false,
        noInventedGuardReceipt: !sample.observation?.receipt,
      },
    };
  }

  if (sample.providerStatus === "absent" || sample.observation?.state === "unknown") {
    return {
      ...base,
      outcome: "inconclusive",
      inconclusiveReason: "absent_ledger_key",
      publishable: false,
      assertions: {
        actualHistoricalTestnetTransaction: false,
        outsideRpcRetention: true,
        hashAndResultXdrVerified: false,
        noInventedGuardReceipt: !sample.observation?.receipt,
      },
    };
  }

  const obs = sample.observation;
  const confirmed =
    obs !== undefined &&
    obs.state === "succeeded" &&
    obs.provider === sample.provider &&
    !obs.receipt;

  if (!confirmed) {
    return {
      ...base,
      outcome: "inconclusive",
      inconclusiveReason: "archive_policy_mismatch",
      publishable: false,
      assertions: {
        actualHistoricalTestnetTransaction: false,
        outsideRpcRetention: true,
        hashAndResultXdrVerified: false,
        noInventedGuardReceipt: !obs?.receipt,
      },
    };
  }

  return {
    ...base,
    outcome: "confirmed_archival_evidence",
    publishable: true,
    assertions: {
      actualHistoricalTestnetTransaction: true,
      outsideRpcRetention: true,
      hashAndResultXdrVerified: true,
      noInventedGuardReceipt: true,
    },
  };
}

/** Reject any inconclusive sample before publishing confirmed archival evidence. */
export function assertPublishableArchivalEvidence(
  report: ArchiveEvidenceReport,
): void {
  assert(
    report.outcome === "confirmed_archival_evidence" && report.publishable,
    `InconclusiveArchiveObservation:${report.inconclusiveReason ?? "unknown"}`,
  );
}

/** Write confirmed archival evidence to disk, refusing inconclusive samples. */
export async function publishArchiveEvidence(
  destination: URL | string,
  report: ArchiveEvidenceReport,
): Promise<void> {
  assertPublishableArchivalEvidence(report);
  await writeFile(destination, JSON.stringify(report, null, 2) + "\n");
}
