import { assert } from "./policy.js";

export interface SimulatedRouteEstimate {
  label: string;
  epoch: string;
  destination: string;
  simulatedAmounts: {
    destinationShares: string;
    deposited: string[];
    converted: string[];
    refunds: string[];
  };
}

export interface SimulatedStage {
  status: "simulated" | "failed";
  routes: SimulatedRouteEstimate[];
}

export interface CommittedOperationRecord {
  label: string;
  hash: string;
  ledger: number;
  receipt?: {
    destinationShares: string;
    deposited: string[];
    converted: string[];
    refunds: string[];
  };
}

export interface CommittedStage {
  status: "not_submitted" | "committed" | "failed";
  operations: CommittedOperationRecord[];
}

export interface MigrationCliOutput {
  mode: "rehearsal" | "submission";
  simulated: SimulatedStage;
  committed: CommittedStage;
}

function hasNonEmptyReceiptField(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasNonEmptyReceiptField);
  for (const [k, v] of Object.entries(value)) {
    if (
      (k === "receipt" || k === "receipts") &&
      v !== undefined &&
      v !== null &&
      (!Array.isArray(v) || v.length > 0)
    ) {
      return true;
    }
    if (hasNonEmptyReceiptField(v)) return true;
  }
  return false;
}

/**
 * Acceptance check verifying that simulated and committed stages are described
 * independently and a rehearsal never labels simulated amounts as a receipt.
 */
export function assertRehearsalHasNoReceipt(output: MigrationCliOutput): void {
  assert(
    output.simulated !== undefined && output.committed !== undefined,
    "MissingIndependentStages",
  );
  if (output.mode === "rehearsal" || output.committed.status === "not_submitted") {
    assert(
      output.committed.status === "not_submitted",
      "RehearsalMustNotReportCommitted",
    );
    assert(
      output.committed.operations.length === 0,
      "RehearsalMustHaveNoCommittedOperations",
    );
    assert(
      !hasNonEmptyReceiptField(output),
      "RehearsalLabeledSimulatedAmountsAsReceipt",
    );
  }
}

/** Build a validated migration rehearsal CLI output with independent stages. */
export function buildMigrationRehearsalOutput(
  routes: SimulatedRouteEstimate[],
): MigrationCliOutput {
  const output: MigrationCliOutput = {
    mode: "rehearsal",
    simulated: {
      status: "simulated",
      routes,
    },
    committed: {
      status: "not_submitted",
      operations: [],
    },
  };
  assertRehearsalHasNoReceipt(output);
  return output;
}
