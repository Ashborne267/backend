/** Measure both actual committed migration directions against current protocol limits. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rpc, xdr, scValToNative, Transaction } from "@stellar/stellar-sdk";
import { bundleSchema, txV1 } from "../src/index.js";

export interface ResourceMeasurement {
  resource: string;
  used: number;
  limit: number;
  headroomPercent: number;
  passes: boolean;
}

export interface MigrationRouteShape {
  assets: number;
  sourceSwaps: number;
  destinationAssets: number;
  destinationSwaps: number;
}

export interface MigrationResourceSample {
  epoch?: string;
  network: string;
  protocol: number;
  settingsLedger?: number;
  transactionHash?: string;
  transactionLedger?: number;
  route?: MigrationRouteShape;
  settings?: Record<string, unknown>;
  comparisons: ResourceMeasurement[];
}

export type EpochComparisonStatus =
  | "compared"
  | "incompatible_network_settings"
  | "incompatible_route"
  | "unmatched_epoch";

export interface MeasurementComparison {
  resource: string;
  status: "compared" | "unmatched_measurement";
  limit?: number;
  baselineUsed?: number;
  candidateUsed?: number;
  usedDelta?: number;
  baselineHeadroomPercent?: number;
  candidateHeadroomPercent?: number;
  headroomDeltaPercent?: number;
  baselinePasses?: boolean;
  candidatePasses?: boolean;
  note?: string;
}

export interface EpochComparison {
  epoch: string;
  status: EpochComparisonStatus;
  reasons: string[];
  network?: { baseline: string; candidate: string };
  protocol?: { baseline: number; candidate: number };
  measurements: MeasurementComparison[];
}

export interface MigrationComparisonReport {
  ok: boolean;
  comparedEpochs: number;
  incompatibleEpochs: number;
  unmatchedEpochs: number;
  epochs: EpochComparison[];
}

function indexByEpoch(
  samples: MigrationResourceSample[],
): { map: Map<string, MigrationResourceSample>; missingCount: number } {
  const map = new Map<string, MigrationResourceSample>();
  let missingCount = 0;
  for (const sample of samples) {
    if (!sample.epoch || !sample.epoch.trim()) {
      missingCount++;
      continue;
    }
    map.set(sample.epoch, sample);
  }
  return { map, missingCount };
}

function routesEqual(a: MigrationRouteShape, b: MigrationRouteShape): boolean {
  return (
    a.assets === b.assets &&
    a.sourceSwaps === b.sourceSwaps &&
    a.destinationAssets === b.destinationAssets &&
    a.destinationSwaps === b.destinationSwaps
  );
}

export function compareMigrationSamples(
  baseline: MigrationResourceSample[],
  candidate: MigrationResourceSample[],
): MigrationComparisonReport {
  const baseIndex = indexByEpoch(baseline);
  const candIndex = indexByEpoch(candidate);
  const epochs: EpochComparison[] = [];

  if (baseIndex.missingCount > 0 || candIndex.missingCount > 0) {
    epochs.push({
      epoch: "<missing>",
      status: "unmatched_epoch",
      reasons: [
        `Samples missing epoch identifier (baseline: ${baseIndex.missingCount}, candidate: ${candIndex.missingCount})`,
      ],
      measurements: [],
    });
  }

  const allEpochs = new Set<string>([
    ...baseIndex.map.keys(),
    ...candIndex.map.keys(),
  ]);

  for (const epoch of allEpochs) {
    const bSample = baseIndex.map.get(epoch);
    const cSample = candIndex.map.get(epoch);

    if (!bSample || !cSample) {
      epochs.push({
        epoch,
        status: "unmatched_epoch",
        reasons: [
          !bSample
            ? "Epoch present only in candidate samples"
            : "Epoch present only in baseline samples",
        ],
        measurements: [],
      });
      continue;
    }

    const networkReasons: string[] = [];
    if (bSample.network !== cSample.network) {
      networkReasons.push(
        `Network mismatch: baseline "${bSample.network}" vs candidate "${cSample.network}"`,
      );
    }
    if (bSample.protocol !== cSample.protocol) {
      networkReasons.push(
        `Protocol version mismatch: baseline ${bSample.protocol} vs candidate ${cSample.protocol}`,
      );
    }

    const bMap = new Map(bSample.comparisons.map((m) => [m.resource, m]));
    const cMap = new Map(cSample.comparisons.map((m) => [m.resource, m]));
    const allResources = new Set<string>([...bMap.keys(), ...cMap.keys()]);

    for (const resource of allResources) {
      const bm = bMap.get(resource);
      const cm = cMap.get(resource);
      if (bm && cm && bm.limit !== cm.limit) {
        networkReasons.push(
          `Limit mismatch for ${resource}: baseline ${bm.limit} vs candidate ${cm.limit}`,
        );
      }
    }

    if (networkReasons.length > 0) {
      epochs.push({
        epoch,
        status: "incompatible_network_settings",
        reasons: networkReasons,
        network: { baseline: bSample.network, candidate: cSample.network },
        protocol: { baseline: bSample.protocol, candidate: cSample.protocol },
        measurements: [],
      });
      continue;
    }

    if (
      bSample.route &&
      cSample.route &&
      !routesEqual(bSample.route, cSample.route)
    ) {
      epochs.push({
        epoch,
        status: "incompatible_route",
        reasons: [
          `Route shape mismatch for epoch ${epoch}: baseline ${JSON.stringify(bSample.route)} vs candidate ${JSON.stringify(cSample.route)}`,
        ],
        network: { baseline: bSample.network, candidate: cSample.network },
        protocol: { baseline: bSample.protocol, candidate: cSample.protocol },
        measurements: [],
      });
      continue;
    }

    const measurements: MeasurementComparison[] = [];
    for (const resource of allResources) {
      const bm = bMap.get(resource);
      const cm = cMap.get(resource);
      if (!bm || !cm) {
        measurements.push({
          resource,
          status: "unmatched_measurement",
          note: !bm ? "Missing in baseline" : "Missing in candidate",
        });
        continue;
      }
      measurements.push({
        resource,
        status: "compared",
        limit: cm.limit,
        baselineUsed: bm.used,
        candidateUsed: cm.used,
        usedDelta: cm.used - bm.used,
        baselineHeadroomPercent: bm.headroomPercent,
        candidateHeadroomPercent: cm.headroomPercent,
        headroomDeltaPercent: cm.headroomPercent - bm.headroomPercent,
        baselinePasses: bm.passes,
        candidatePasses: cm.passes,
      });
    }

    epochs.push({
      epoch,
      status: "compared",
      reasons: [],
      network: { baseline: bSample.network, candidate: cSample.network },
      protocol: { baseline: bSample.protocol, candidate: cSample.protocol },
      measurements,
    });
  }

  const comparedEpochs = epochs.filter((e) => e.status === "compared").length;
  const incompatibleEpochs = epochs.filter(
    (e) =>
      e.status === "incompatible_network_settings" ||
      e.status === "incompatible_route",
  ).length;
  const unmatchedEpochs = epochs.filter(
    (e) => e.status === "unmatched_epoch",
  ).length;
  const allMeasurementsValid = epochs.every(
    (e) =>
      e.status === "compared" &&
      e.measurements.every(
        (m) => m.status === "compared" && m.candidatePasses === true,
      ),
  );

  return {
    ok:
      incompatibleEpochs === 0 &&
      unmatchedEpochs === 0 &&
      comparedEpochs > 0 &&
      allMeasurementsValid,
    comparedEpochs,
    incompatibleEpochs,
    unmatchedEpochs,
    epochs,
  };
}

export function formatMigrationComparisonHuman(
  report: MigrationComparisonReport,
): string {
  const lines: string[] = [
    `${report.ok ? "PASS" : "FAIL"} migration headroom comparison: ${report.comparedEpochs} compared, ${report.incompatibleEpochs} incompatible, ${report.unmatchedEpochs} unmatched`,
  ];
  for (const epoch of report.epochs) {
    lines.push(`- ${epoch.epoch}: ${epoch.status}`);
    for (const reason of epoch.reasons) {
      lines.push(`    reason: ${reason}`);
    }
    for (const m of epoch.measurements) {
      if (m.status === "unmatched_measurement") {
        lines.push(`    ${m.resource}: unmatched (${m.note})`);
      } else {
        const sign = (m.headroomDeltaPercent ?? 0) >= 0 ? "+" : "";
        lines.push(
          `    ${m.resource}: ${m.baselineUsed} -> ${m.candidateUsed} / ${m.limit} (headroom ${m.candidateHeadroomPercent?.toFixed(2)}%, ${sign}${m.headroomDeltaPercent?.toFixed(2)}%)`,
        );
      }
    }
  }
  return lines.join("\n");
}

async function runLiveMeasurement() {
  const registry = (
    JSON.parse(
      await readFile(
        new URL("../deployments/index.json", import.meta.url),
        "utf8",
      ),
    ) as unknown[]
  ).map((v) => bundleSchema.parse(v));
  const proof = JSON.parse(
    await readFile(
      new URL(
        "../../../contracts/evidence/freighter-exit-tools.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const s = new rpc.Server("https://soroban-testnet.stellar.org", {
      timeout: 20000,
    }),
    reports = [];
  for (const b of registry.filter((b) => b.migration)) {
    const operation = proof.operations[b.epoch];
    const result = await s.getTransaction(operation.hash);
    if (result.status !== "SUCCESS" || result.resultMetaXdr.type !== "v4")
      throw Error("Committed protocol metadata required");
    const metrics: Record<string, number> = {};
    for (const event of result.resultMetaXdr.v4.diagnosticEvents) {
      if (event.event.body.type !== "v0") continue;
      const v = event.event.body.v0,
        topics = v.topics.map(scValToNative);
      if (topics[0] === "core_metrics")
        metrics[String(topics[1])] = Number(scValToNative(v.data));
    }
    const ids = [
      "configSettingContractComputeV0",
      "configSettingContractLedgerCostV0",
      "configSettingContractEventsV0",
      "configSettingContractBandwidthV0",
      "configSettingContractLedgerCostExtV0",
      "configSettingContractDataKeySizeBytes",
      "configSettingContractDataEntrySizeBytes",
    ] as const;
    const keys = ids.map((id) =>
        xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({
            configSettingId: xdr.ConfigSettingId[id],
          }),
        ),
      ),
      entries = await s.getLedgerEntries(...keys);
    const settings = Object.assign(
      {},
      ...JSON.parse(JSON.stringify(entries)).entries.map(
        (e: any) => e.val.config_setting,
      ),
    );
    const compute = settings.contract_compute_v0,
      io = settings.contract_ledger_cost_v0,
      events = settings.contract_events_v0,
      bandwidth = settings.contract_bandwidth_v0,
      ext = settings.contract_ledger_cost_ext_v0;
    const tx = new Transaction(result.envelopeXdr, b.networkPassphrase),
      body = txV1(tx);
    if (body.ext.type !== "sorobanData") throw Error("Resources missing");
    const resources = body.ext.sorobanData.resources;
    const values: [string, number, number][] = [
      [
        "instructions",
        Math.max(metrics.cpu_insn!, resources.instructions),
        Number(compute.tx_max_instructions),
      ],
      ["memoryBytes", metrics.mem_byte!, compute.tx_memory_limit],
      [
        "diskReadBytes",
        Math.max(metrics.ledger_read_byte!, resources.diskReadBytes),
        io.tx_max_disk_read_bytes,
      ],
      [
        "writeBytes",
        Math.max(metrics.ledger_write_byte!, resources.writeBytes),
        io.tx_max_write_bytes,
      ],
      [
        "footprintEntries",
        resources.footprint.readOnly.length +
          resources.footprint.readWrite.length,
        ext.tx_max_footprint_entries,
      ],
      [
        "writeEntries",
        resources.footprint.readWrite.length,
        io.tx_max_write_ledger_entries,
      ],
      [
        "eventsAndReturnBytes",
        metrics.emit_event_byte! + (result.returnValue?.toXDR().length ?? 0),
        events.tx_max_contract_events_size_bytes,
      ],
      [
        "transactionBytes",
        result.envelopeXdr.toXDR().length,
        bandwidth.tx_max_size_bytes,
      ],
      [
        "largestDataKeyBytes",
        metrics.max_rw_key_byte!,
        settings.contract_data_key_size_bytes,
      ],
      [
        "largestDataEntryBytes",
        metrics.max_rw_data_byte!,
        settings.contract_data_entry_size_bytes,
      ],
    ];
    const comparisons = values.map(([resource, used, limit]) => ({
      resource,
      used,
      limit,
      headroomPercent: ((limit - used) * 100) / limit,
      passes:
        Number.isFinite(used) &&
        Number.isFinite(limit) &&
        used >= 0 &&
        limit > 0 &&
        used <= limit * 0.8,
    }));
    if (comparisons.some((v) => !v.passes))
      throw Error(
        "Insufficient or unmeasured headroom: " + JSON.stringify(comparisons),
      );
    const evidence = {
      epoch: b.epoch,
      checkedAt: new Date().toISOString(),
      network: b.networkPassphrase,
      protocol: Number((await s.getNetwork()).protocolVersion),
      settingsLedger: entries.latestLedger,
      transactionHash: operation.hash,
      transactionLedger: result.ledger,
      route: {
        assets: b.profile.assets.length,
        sourceSwaps: b.profile.assets.filter((a) => a.pair).length,
        destinationAssets: b.migration!.destination_assets.length,
        destinationSwaps: b.migration!.destination_assets.filter((a) => a.pair)
          .length,
      },
      metrics,
      declaredResources: JSON.parse(JSON.stringify(resources)),
      settings,
      comparisons,
      allMeasuredLimitsHaveAtLeast20PercentHeadroom: true,
      scope:
        "Committed partial cross-asset migration. These live-entry measurements do not establish cold archived-entry costs or support for different strategies.",
    };
    reports.push(evidence);
  }
  await writeFile(
    new URL(
      "../../../contracts/evidence/testnet-migration-resources.json",
      import.meta.url,
    ),
    JSON.stringify(reports, null, 2) + "\n",
  );
  console.log(
    "PASS both committed migration directions: all ten measured limits have at least20percent headroom",
  );
}

async function main() {
  const args = process.argv.slice(2);
  const compareIndex = args.indexOf("--compare");
  if (compareIndex !== -1) {
    const baselinePath = args[compareIndex + 1];
    const candidatePath = args[compareIndex + 2];
    if (!baselinePath || !candidatePath) {
      throw Error(
        "Usage: check-migration-resources.ts --compare <baseline.json> <candidate.json> [--json]",
      );
    }
    const jsonMode = args.includes("--json");
    const baseline = JSON.parse(
      await readFile(resolve(process.cwd(), baselinePath), "utf8"),
    ) as MigrationResourceSample[];
    const candidate = JSON.parse(
      await readFile(resolve(process.cwd(), candidatePath), "utf8"),
    ) as MigrationResourceSample[];
    const report = compareMigrationSamples(baseline, candidate);
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatMigrationComparisonHuman(report));
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  await runLiveMeasurement();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
