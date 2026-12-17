import { describe, expect, it } from "vitest";
import {
  RECOVERY_MATRIX_CASE_IDS,
  createStageIndex,
  loadOrCreateStageIndex,
  markStageCompleted,
  markStageInFlight,
  shouldExecuteCase,
} from "./recovery-matrix-index.js";

describe("RecoveryMatrixStageIndex", () => {
  it("records completed and pending case IDs plus public hashes and skips completed cases on resume", () => {
    const index = createStageIndex(
      RECOVERY_MATRIX_CASE_IDS,
      "2026-10-27T10:00:00.000Z",
    );
    expect(index.completedCaseIds).toEqual([]);
    expect(index.pendingCaseIds).toEqual([...RECOVERY_MATRIX_CASE_IDS]);

    const hash1 = "11".repeat(32);
    const hash2 = "22".repeat(32);

    markStageInFlight(
      index,
      "http_response_lost_after_durable_admission",
      hash1,
      "digest-1",
      "2026-10-27T10:00:05.000Z",
    );
    expect(index.inFlightCaseId).toBe("http_response_lost_after_durable_admission");
    expect(index.publicHashes.http_response_lost_after_durable_admission).toBe(hash1);

    markStageCompleted(
      index,
      "http_response_lost_after_durable_admission",
      hash1,
      "digest-1",
      "2026-10-27T10:00:10.000Z",
    );
    expect(index.inFlightCaseId).toBeUndefined();
    expect(index.completedCaseIds).toEqual([
      "http_response_lost_after_durable_admission",
    ]);
    expect(index.pendingCaseIds).toEqual([
      "independent_provider_concurrent_submit_and_workers",
      "rpc_response_lost_after_provider_acceptance",
      "sigkill_after_provider_acceptance_before_observation",
    ]);

    // Simulate interruption during case 2 and resume from persisted JSON
    markStageInFlight(
      index,
      "independent_provider_concurrent_submit_and_workers",
      hash2,
      "digest-2",
      "2026-10-27T10:00:15.000Z",
    );
    const persisted = JSON.parse(JSON.stringify({ stageIndex: index }));
    const resumed = loadOrCreateStageIndex(persisted);

    expect(
      shouldExecuteCase(resumed, "http_response_lost_after_durable_admission"),
    ).toBe(false);
    expect(
      shouldExecuteCase(
        resumed,
        "independent_provider_concurrent_submit_and_workers",
      ),
    ).toBe(true);
    expect(resumed.inFlightCaseId).toBe(
      "independent_provider_concurrent_submit_and_workers",
    );
    expect(resumed.publicHashes).toEqual({
      http_response_lost_after_durable_admission: hash1,
      independent_provider_concurrent_submit_and_workers: hash2,
    });
  });

  it("rejects completing an already completed case with a mismatched hash or corrupt checkpoint", () => {
    const index = createStageIndex();
    const hash1 = "aa".repeat(32);
    markStageCompleted(
      index,
      "http_response_lost_after_durable_admission",
      hash1,
    );

    expect(() =>
      markStageCompleted(
        index,
        "http_response_lost_after_durable_admission",
        "bb".repeat(32),
      ),
    ).toThrow(/mismatch/i);

    expect(() =>
      loadOrCreateStageIndex({
        stageIndex: {
          cases: {
            http_response_lost_after_durable_admission: {
              status: "completed",
            },
          },
        },
      }),
    ).toThrow(/missing txHash/i);
  });
});
