import { describe, expect, it } from "vitest";
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { buildSyntheticQueueBatch } from "./synthetic-queue.js";

describe("synthetic queue batch builder", () => {
  it("generates deterministic mixed pending and terminal records", () => {
    const first = buildSyntheticQueueBatch({
      seed: "latency-bench-42",
      total: 12,
      pendingCount: 5,
    });
    const second = buildSyntheticQueueBatch({
      seed: "latency-bench-42",
      total: 12,
      pendingCount: 5,
    });
    expect(first).toEqual(second);
    expect(first).toHaveLength(12);

    const pending = first.filter(
      (r) => r.state === "recorded" || r.state === "pending" || r.state === "unknown",
    );
    const terminal = first.filter(
      (r) => r.state === "succeeded" || r.state === "failed",
    );
    expect(pending).toHaveLength(5);
    expect(terminal).toHaveLength(7);
    // Mixed order: not all pending records grouped at the start.
    expect(first.slice(0, 5).every((r) => pending.includes(r))).toBe(false);
  });

  it("never requires or embeds captured user transaction XDR bytes", () => {
    const batch = buildSyntheticQueueBatch({
      seed: "no-user-bytes",
      total: 10,
      pendingCount: 6,
    });
    for (const record of batch) {
      if (record.payloadMarker !== null) {
        expect(record.payloadMarker).toMatch(/^synthetic-benchmark:/);
        expect(() =>
          TransactionBuilder.fromXDR(record.payloadMarker!, "Test SDF Network ; September 2015"),
        ).toThrow();
      } else {
        expect(["succeeded", "failed"]).toContain(record.state);
      }
      expect(record.txHash).toMatch(/^[a-f0-9]{64}$/);
      expect(record.owner).toMatch(/^G[A-Z0-9]{55}$/);
    }
  });

  it("rejects invalid counts", () => {
    expect(() => buildSyntheticQueueBatch({ total: -1 })).toThrow(RangeError);
    expect(() =>
      buildSyntheticQueueBatch({ total: 4, pendingCount: 5 }),
    ).toThrow(RangeError);
  });
});
