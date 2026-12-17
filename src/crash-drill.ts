/** Observable per-phase accounting and cleanup tracker for crash recovery drills. */

export type CrashPhaseStatus = "pending" | "completed" | "incomplete";

export interface CrashPhaseSummary {
  phase: string;
  startedPids: number[];
  restartedPids: number[];
  killedPids: number[];
  recoveredHashes: string[];
  status: CrashPhaseStatus;
  detail?: string;
}

export interface CleanupRecord {
  step: string;
  ok: boolean;
  detail?: string;
}

export interface CrashDrillSummary {
  status: "complete" | "incomplete";
  incompleteReason?: string;
  restartedProcessCount: number;
  restartedPids: number[];
  recoveredHashes: string[];
  phases: CrashPhaseSummary[];
  cleanup: CleanupRecord[];
}

export class CrashDrillAccounting {
  private phases: CrashPhaseSummary[] = [];
  private activePhaseIndex: number | null = null;
  private cleanupRecords: CleanupRecord[] = [];
  private incompleteReason?: string;
  private completed = false;

  beginPhase(phase: string, detail?: string): void {
    if (this.activePhaseIndex !== null) {
      const current = this.phases[this.activePhaseIndex]!;
      if (current.status === "pending") {
        current.status = "completed";
      }
    }
    this.phases.push({
      phase,
      startedPids: [],
      restartedPids: [],
      killedPids: [],
      recoveredHashes: [],
      status: "pending",
      ...(detail !== undefined ? { detail } : {}),
    });
    this.activePhaseIndex = this.phases.length - 1;
  }

  private currentPhase(): CrashPhaseSummary {
    if (this.activePhaseIndex === null) {
      this.beginPhase("default");
    }
    return this.phases[this.activePhaseIndex!]!;
  }

  recordProcessStart(pid: number, restarted = false): void {
    const phase = this.currentPhase();
    phase.startedPids.push(pid);
    if (restarted) {
      phase.restartedPids.push(pid);
    }
  }

  recordProcessKill(pid: number): void {
    this.currentPhase().killedPids.push(pid);
  }

  recordRecoveredHash(hash: string): void {
    const phase = this.currentPhase();
    if (!phase.recoveredHashes.includes(hash)) {
      phase.recoveredHashes.push(hash);
    }
  }

  completePhase(detail?: string): void {
    const phase = this.currentPhase();
    phase.status = "completed";
    if (detail !== undefined) {
      phase.detail = detail;
    }
    this.activePhaseIndex = null;
  }

  completeRun(): void {
    if (this.incompleteReason !== undefined) {
      return;
    }
    if (this.activePhaseIndex !== null) {
      this.completePhase();
    }
    this.completed = true;
  }

  failRun(reason: string): void {
    this.completed = false;
    this.incompleteReason = reason;
    if (this.activePhaseIndex !== null) {
      const phase = this.phases[this.activePhaseIndex]!;
      if (phase.status === "pending") {
        phase.status = "incomplete";
        phase.detail = reason;
      }
      this.activePhaseIndex = null;
    }
  }

  recordCleanup(step: string, ok: boolean, detail?: string): void {
    this.cleanupRecords.push({
      step,
      ok,
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  summary(): CrashDrillSummary {
    const restartedPids = this.phases.flatMap((p) => p.restartedPids);
    const recoveredHashes = Array.from(
      new Set(this.phases.flatMap((p) => p.recoveredHashes)),
    );
    const isComplete =
      this.completed &&
      this.incompleteReason === undefined &&
      this.phases.length > 0 &&
      this.phases.every((p) => p.status === "completed");

    return {
      status: isComplete ? "complete" : "incomplete",
      ...(this.incompleteReason !== undefined
        ? { incompleteReason: this.incompleteReason }
        : {}),
      restartedProcessCount: restartedPids.length,
      restartedPids,
      recoveredHashes,
      phases: this.phases.map((p) => ({
        ...p,
        startedPids: [...p.startedPids],
        restartedPids: [...p.restartedPids],
        killedPids: [...p.killedPids],
        recoveredHashes: [...p.recoveredHashes],
      })),
      cleanup: [...this.cleanupRecords],
    };
  }

  formatSummary(): string {
    const s = this.summary();
    const lines = [
      `Crash drill ${s.status.toUpperCase()}${s.incompleteReason ? ` (${s.incompleteReason})` : ""}`,
      `Restarted processes (${s.restartedProcessCount}): ${s.restartedPids.length ? s.restartedPids.join(", ") : "none"}`,
      `Recovered public hashes (${s.recoveredHashes.length}): ${s.recoveredHashes.length ? s.recoveredHashes.join(", ") : "none"}`,
    ];
    for (const p of s.phases) {
      lines.push(
        `  - phase=${p.phase} status=${p.status} started=[${p.startedPids.join(",")}] restarted=[${p.restartedPids.join(",")}] killed=[${p.killedPids.join(",")}] recovered=[${p.recoveredHashes.join(",")}]${p.detail ? ` detail=${p.detail}` : ""}`,
      );
    }
    if (s.cleanup.length > 0) {
      lines.push(
        `Cleanup: ${s.cleanup.map((c) => `${c.step}=${c.ok ? "ok" : "failed"}${c.detail ? `(${c.detail})` : ""}`).join(", ")}`,
      );
    }
    return lines.join("\n");
  }
}
