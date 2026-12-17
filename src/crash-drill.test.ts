import { describe, expect, it } from "vitest";
import { CrashDrillAccounting } from "./crash-drill.js";

describe("CrashDrillAccounting", () => {
  it("records per-phase restarted processes, recovered public hashes, and cleanup on the normal path", () => {
    const accounting = new CrashDrillAccounting();
    const txHash = "ab".repeat(32);

    accounting.beginPhase("submit_and_sigkill_before_send");
    accounting.recordProcessStart(1001, false);
    accounting.recordProcessKill(1001);
    accounting.completePhase("killed before RPC send");

    accounting.beginPhase("restart_and_recover");
    accounting.recordProcessStart(1002, true);
    accounting.recordRecoveredHash(txHash);
    accounting.completePhase("committed on testnet");

    accounting.completeRun();
    accounting.recordCleanup("childProcess", true, "stopped pid 1002");
    accounting.recordCleanup("pgPool", true);
    accounting.recordCleanup("embeddedPostgres", true);
    accounting.recordCleanup("tempDir", true);

    const summary = accounting.summary();
    expect(summary.status).toBe("complete");
    expect(summary.incompleteReason).toBeUndefined();
    expect(summary.restartedProcessCount).toBe(1);
    expect(summary.restartedPids).toEqual([1002]);
    expect(summary.recoveredHashes).toEqual([txHash]);
    expect(summary.phases).toHaveLength(2);
    expect(summary.phases[0]).toMatchObject({
      phase: "submit_and_sigkill_before_send",
      status: "completed",
      startedPids: [1001],
      restartedPids: [],
      killedPids: [1001],
      recoveredHashes: [],
    });
    expect(summary.phases[1]).toMatchObject({
      phase: "restart_and_recover",
      status: "completed",
      startedPids: [1002],
      restartedPids: [1002],
      recoveredHashes: [txHash],
    });
    expect(summary.cleanup.every((c) => c.ok)).toBe(true);

    const formatted = accounting.formatSummary();
    expect(formatted).toContain("Crash drill COMPLETE");
    expect(formatted).toContain("Restarted processes (1): 1002");
    expect(formatted).toContain(`Recovered public hashes (1): ${txHash}`);
    expect(formatted).toContain("Cleanup: childProcess=ok(stopped pid 1002)");
  });

  it("exits with an incomplete result and preserves cleanup accounting when interrupted", () => {
    const accounting = new CrashDrillAccounting();

    accounting.beginPhase("submit_and_sigkill_before_send");
    accounting.recordProcessStart(2001, false);
    accounting.recordProcessKill(2001);
    accounting.completePhase();

    accounting.beginPhase("restart_and_recover");
    accounting.recordProcessStart(2002, true);
    accounting.failRun("Interrupted by SIGINT");

    accounting.recordCleanup("childProcess", true, "terminated pid 2002");
    accounting.recordCleanup("pgPool", true);
    accounting.recordCleanup("embeddedPostgres", true);
    accounting.recordCleanup("tempDir", true);

    const summary = accounting.summary();
    expect(summary.status).toBe("incomplete");
    expect(summary.incompleteReason).toBe("Interrupted by SIGINT");
    expect(summary.restartedProcessCount).toBe(1);
    expect(summary.restartedPids).toEqual([2002]);
    expect(summary.recoveredHashes).toEqual([]);
    expect(summary.phases[1]?.status).toBe("incomplete");

    const formatted = accounting.formatSummary();
    expect(formatted).toContain("Crash drill INCOMPLETE (Interrupted by SIGINT)");
    expect(formatted).toContain("Recovered public hashes (0): none");
  });
});
