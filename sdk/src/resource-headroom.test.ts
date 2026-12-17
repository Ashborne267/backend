import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bundleSchema } from "./model.js";
import {
  assertRouteHeadroom,
  formatRouteHeadroomSummary,
  summarizeRouteHeadroom,
  type ProtocolResourceLimits,
  type ResourceUsageInput,
} from "./resource-headroom.js";

const TESTNET_LIMITS: ProtocolResourceLimits = {
  instructions: 100_000_000,
  memoryBytes: 41_943_040,
  diskReadBytes: 200_000,
  writeBytes: 132_096,
  footprintEntries: 100,
  writeEntries: 50,
  eventsAndReturnBytes: 16_384,
  transactionBytes: 131_072,
  largestDataKeyBytes: 250,
  largestDataEntryBytes: 65_536,
};

function loadHostUsage(): ResourceUsageInput {
  const host = JSON.parse(
    readFileSync(new URL("../fixtures/host.json", import.meta.url), "utf8"),
  ) as { resources_debug: string };
  const field = (name: string) => {
    const match = host.resources_debug.match(new RegExp(`${name}:\\s*(\\d+)`));
    if (!match) throw new Error(`Missing ${name} in host.json`);
    return Number(match[1]);
  };
  return {
    instructions: field("instructions"),
    memoryBytes: field("mem_bytes"),
    diskReadBytes: field("disk_read_bytes"),
    writeBytes: field("write_bytes"),
    footprintEntries:
      field("disk_read_entries") +
      field("memory_read_entries") +
      field("write_entries"),
    writeEntries: field("write_entries"),
    eventsAndReturnBytes: field("contract_events_size_bytes"),
    transactionBytes: 4096,
    largestDataKeyBytes: 64,
    largestDataEntryBytes: 1024,
  };
}

describe("resource headroom per withdrawal route", () => {
  it("reports consumed amounts, limits, percentage headroom, and observed ledger for checked-in routes", () => {
    const bundles = (
      JSON.parse(
        readFileSync(
          new URL("../deployments/index.json", import.meta.url),
          "utf8",
        ),
      ) as unknown[]
    ).map((b) => bundleSchema.parse(b));
    const preflight = JSON.parse(
      readFileSync(
        new URL("../fixtures/testnet-fee-preflight.json", import.meta.url),
        "utf8",
      ),
    ) as { results: { epoch: string; preparedLedger: number }[] };
    const ledgerByEpoch = new Map(
      preflight.results.map((r) => [r.epoch, r.preparedLedger]),
    );
    const usage = loadHostUsage();
    const withdrawalRoutes = bundles.filter((b) => !b.migration);
    expect(withdrawalRoutes.length).toBeGreaterThan(0);

    for (const bundle of withdrawalRoutes) {
      const observedLedger = ledgerByEpoch.get(bundle.epoch) ?? 5450331;
      const summary = summarizeRouteHeadroom({
        bundle,
        observedLedger,
        settingsLedger: observedLedger,
        used: usage,
        limits: TESTNET_LIMITS,
      });

      assertRouteHeadroom(summary);
      expect(summary.epoch).toBe(bundle.epoch);
      expect(summary.observedLedger).toBe(observedLedger);
      expect(summary.allMeasuredLimitsHaveAtLeast20PercentHeadroom).toBe(true);
      expect(summary.minHeadroomPercent).toBeGreaterThanOrEqual(20);

      const formatted = formatRouteHeadroomSummary(summary);
      expect(formatted).toContain(bundle.epoch);
      expect(formatted).toContain(`Observed ledger: ${observedLedger}`);
      expect(formatted).toContain("instructions: 20392023 / 100000000 (79.61% headroom) [PASS]");
      expect(formatted).toContain("Result: PASS");
    }
  });

  it("fails with diagnostics when headroom drops below 20% or a metric is invalid", () => {
    const bundle = bundleSchema.parse(
      JSON.parse(
        readFileSync(
          new URL("../deployments/index.json", import.meta.url),
          "utf8",
        ),
      )[0],
    );
    const usage = loadHostUsage();

    const tight = summarizeRouteHeadroom({
      bundle,
      observedLedger: 5450331,
      settingsLedger: 5450331,
      used: { ...usage, instructions: 90_000_000 },
      limits: TESTNET_LIMITS,
    });
    expect(tight.allMeasuredLimitsHaveAtLeast20PercentHeadroom).toBe(false);
    expect(tight.comparisons[0]?.headroomPercent).toBe(10);
    expect(tight.comparisons[0]?.passes).toBe(false);
    expect(() => assertRouteHeadroom(tight)).toThrow(
      /instructions \(used=90000000, limit=100000000, headroom=10\.00%\)/,
    );
    expect(formatRouteHeadroomSummary(tight)).toContain("Result: FAIL");

    const invalidMetric = summarizeRouteHeadroom({
      bundle,
      observedLedger: 5450331,
      settingsLedger: 5450331,
      used: { ...usage, memoryBytes: Number.NaN },
      limits: TESTNET_LIMITS,
    });
    expect(invalidMetric.allMeasuredLimitsHaveAtLeast20PercentHeadroom).toBe(
      false,
    );
    expect(() => assertRouteHeadroom(invalidMetric)).toThrow(/memoryBytes/);

    expect(() =>
      summarizeRouteHeadroom({
        bundle,
        observedLedger: 0,
        settingsLedger: 5450331,
        used: usage,
        limits: TESTNET_LIMITS,
      }),
    ).toThrow(/Invalid observedLedger/);
  });
});
