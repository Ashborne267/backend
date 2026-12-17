import type { DeploymentBundle } from "./model.js";

export const HEADROOM_MIN_PERCENT = 20;

export interface ResourceUsageInput {
  instructions: number;
  memoryBytes: number;
  diskReadBytes: number;
  writeBytes: number;
  footprintEntries: number;
  writeEntries: number;
  eventsAndReturnBytes: number;
  transactionBytes: number;
  largestDataKeyBytes: number;
  largestDataEntryBytes: number;
}

export type ProtocolResourceLimits = ResourceUsageInput;

export interface ResourceComparison {
  resource: keyof ResourceUsageInput;
  used: number;
  limit: number;
  headroomPercent: number;
  passes: boolean;
}

export interface RouteHeadroomSummary {
  epoch: string;
  environment: string;
  observedLedger: number;
  settingsLedger: number;
  transactionHash?: string;
  route: {
    assets: number;
    swaps: number;
    settlement: string;
    migration: boolean;
  };
  comparisons: ResourceComparison[];
  minHeadroomPercent: number;
  allMeasuredLimitsHaveAtLeast20PercentHeadroom: boolean;
}

const RESOURCE_KEYS: readonly (keyof ResourceUsageInput)[] = [
  "instructions",
  "memoryBytes",
  "diskReadBytes",
  "writeBytes",
  "footprintEntries",
  "writeEntries",
  "eventsAndReturnBytes",
  "transactionBytes",
  "largestDataKeyBytes",
  "largestDataEntryBytes",
];

/** Compare consumed resource metrics against protocol limits and compute percentage headroom. */
export function compareResourceUsage(
  used: ResourceUsageInput,
  limits: ProtocolResourceLimits,
): ResourceComparison[] {
  return RESOURCE_KEYS.map((resource) => {
    const consumed = used[resource];
    const limit = limits[resource];
    const valid =
      Number.isFinite(consumed) &&
      Number.isFinite(limit) &&
      consumed >= 0 &&
      limit > 0;
    const headroomPercent = valid ? ((limit - consumed) * 100) / limit : NaN;
    return {
      resource,
      used: consumed,
      limit,
      headroomPercent,
      passes: valid && headroomPercent >= HEADROOM_MIN_PERCENT,
    };
  });
}

/** Summarize consumed amounts, protocol limits, and headroom for a withdrawal route at an observed ledger. */
export function summarizeRouteHeadroom(input: {
  bundle: DeploymentBundle;
  observedLedger: number;
  settingsLedger: number;
  transactionHash?: string;
  used: ResourceUsageInput;
  limits: ProtocolResourceLimits;
}): RouteHeadroomSummary {
  if (!Number.isSafeInteger(input.observedLedger) || input.observedLedger <= 0) {
    throw new Error(`Invalid observedLedger: ${input.observedLedger}`);
  }
  if (!Number.isSafeInteger(input.settingsLedger) || input.settingsLedger <= 0) {
    throw new Error(`Invalid settingsLedger: ${input.settingsLedger}`);
  }
  const comparisons = compareResourceUsage(input.used, input.limits);
  const minHeadroomPercent = comparisons.every((c) =>
    Number.isFinite(c.headroomPercent),
  )
    ? Math.min(...comparisons.map((c) => c.headroomPercent))
    : NaN;

  return {
    epoch: input.bundle.epoch,
    environment: input.bundle.environment,
    observedLedger: input.observedLedger,
    settingsLedger: input.settingsLedger,
    ...(input.transactionHash ? { transactionHash: input.transactionHash } : {}),
    route: {
      assets: input.bundle.profile.assets.length,
      swaps: input.bundle.profile.assets.filter((a) => a.pair).length,
      settlement: input.bundle.profile.settlement,
      migration: Boolean(input.bundle.migration),
    },
    comparisons,
    minHeadroomPercent,
    allMeasuredLimitsHaveAtLeast20PercentHeadroom: comparisons.every(
      (c) => c.passes,
    ),
  };
}

/** Throw a diagnostic error if any resource fails the minimum 20% headroom check. */
export function assertRouteHeadroom(summary: RouteHeadroomSummary): void {
  if (summary.allMeasuredLimitsHaveAtLeast20PercentHeadroom) return;
  const failing = summary.comparisons
    .filter((c) => !c.passes)
    .map(
      (c) =>
        `${c.resource} (used=${c.used}, limit=${c.limit}, headroom=${
          Number.isFinite(c.headroomPercent)
            ? c.headroomPercent.toFixed(2) + "%"
            : "N/A"
        })`,
    );
  throw new Error(
    `Insufficient or unmeasured headroom for ${summary.epoch} at ledger ${summary.observedLedger}: ${failing.join(", ")}`,
  );
}

/** Format a human-readable headroom report for a withdrawal route. */
export function formatRouteHeadroomSummary(
  summary: RouteHeadroomSummary,
): string {
  const lines = [
    `Route ${summary.epoch} (${summary.environment}, assets=${summary.route.assets}, swaps=${summary.route.swaps}, migration=${summary.route.migration})`,
    `Observed ledger: ${summary.observedLedger} | Settings ledger: ${summary.settingsLedger}${summary.transactionHash ? ` | Tx: ${summary.transactionHash}` : ""}`,
  ];
  for (const c of summary.comparisons) {
    const pct = Number.isFinite(c.headroomPercent)
      ? `${c.headroomPercent.toFixed(2)}%`
      : "N/A";
    lines.push(
      `  ${c.resource}: ${c.used} / ${c.limit} (${pct} headroom) [${c.passes ? "PASS" : "FAIL"}]`,
    );
  }
  const minPct = Number.isFinite(summary.minHeadroomPercent)
    ? `${summary.minHeadroomPercent.toFixed(2)}%`
    : "N/A";
  lines.push(
    `Result: ${summary.allMeasuredLimitsHaveAtLeast20PercentHeadroom ? "PASS" : "FAIL"} (min headroom: ${minPct})`,
  );
  return lines.join("\n");
}

/** Extract protocol resource limits from Soroban ledger config settings. */
export function extractProtocolLimits(
  settings: Record<string, any>,
): ProtocolResourceLimits {
  const compute = settings.contract_compute_v0,
    io = settings.contract_ledger_cost_v0,
    events = settings.contract_events_v0,
    bandwidth = settings.contract_bandwidth_v0,
    ext = settings.contract_ledger_cost_ext_v0;
  return {
    instructions: Number(compute.tx_max_instructions),
    memoryBytes: Number(compute.tx_memory_limit),
    diskReadBytes: Number(io.tx_max_disk_read_bytes),
    writeBytes: Number(io.tx_max_write_bytes),
    footprintEntries: Number(ext.tx_max_footprint_entries),
    writeEntries: Number(io.tx_max_write_ledger_entries),
    eventsAndReturnBytes: Number(events.tx_max_contract_events_size_bytes),
    transactionBytes: Number(bandwidth.tx_max_size_bytes),
    largestDataKeyBytes: Number(settings.contract_data_key_size_bytes),
    largestDataEntryBytes: Number(settings.contract_data_entry_size_bytes),
  };
}

/** Extract resource usage from diagnostic core_metrics and transaction Soroban resources. */
export function extractResourceUsage(
  metrics: Record<string, number>,
  resources: {
    instructions: number;
    diskReadBytes: number;
    writeBytes: number;
    footprint: { readOnly: unknown[]; readWrite: unknown[] };
  },
  eventsAndReturnBytes: number,
  transactionBytes: number,
): ResourceUsageInput {
  return {
    instructions: Math.max(metrics.cpu_insn!, resources.instructions),
    memoryBytes: metrics.mem_byte!,
    diskReadBytes: Math.max(metrics.ledger_read_byte!, resources.diskReadBytes),
    writeBytes: Math.max(metrics.ledger_write_byte!, resources.writeBytes),
    footprintEntries:
      resources.footprint.readOnly.length +
      resources.footprint.readWrite.length,
    writeEntries: resources.footprint.readWrite.length,
    eventsAndReturnBytes,
    transactionBytes,
    largestDataKeyBytes: metrics.max_rw_key_byte!,
    largestDataEntryBytes: metrics.max_rw_data_byte!,
  };
}
