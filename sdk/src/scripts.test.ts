import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatDeploymentsHuman,
  verifyDeployments,
} from "../scripts/check-deployments.js";
import {
  compareMigrationSamples,
  formatMigrationComparisonHuman,
  type MigrationResourceSample,
} from "../scripts/check-migration-resources.js";
import {
  buildFixturePlan,
  formatFixturePlanHuman,
} from "../scripts/testnet-fixture.js";
import {
  buildJourneyStageReport,
  type JourneyEvidenceLike,
} from "../scripts/testnet-journey.js";
import { digest } from "./codec.js";

describe("#106 check-deployments verification summary", () => {
  it("verifies the public deployment registry with readable human output and no RPC URLs", async () => {
    const raw = JSON.parse(
      await readFile(
        new URL("../deployments/index.json", import.meta.url),
        "utf8",
      ),
    );
    const summary = verifyDeployments(raw);
    expect(summary.ok).toBe(true);
    expect(summary.total).toBe(8);
    expect(summary.enabled).toBe(8);
    expect(summary.passed).toBe(8);
    expect(summary.failed).toBe(0);
    expect(summary.epochs.every((e) => e.ok)).toBe(true);

    const human = formatDeploymentsHuman(summary);
    expect(human).toBe("8 known deployment records; 8 enabled for signing.");

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(human).not.toMatch(/https?:\/\//i);
  });

  it("emits typed failure categories for profile hash mismatch, duplicate epoch, and schema errors", async () => {
    const raw = JSON.parse(
      await readFile(
        new URL("../deployments/index.json", import.meta.url),
        "utf8",
      ),
    ) as any[];

    const valid = structuredClone(raw[0]);
    const badHash = structuredClone(raw[0]);
    badHash.epoch = "bad-hash-v1";
    badHash.profileHash = "0".repeat(64);

    const duplicate = structuredClone(raw[0]);
    const badSchema = { environment: "testnet", epoch: "broken-v1" };

    const summary = verifyDeployments([valid, badHash, duplicate, badSchema]);
    expect(summary.ok).toBe(false);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(3);
    expect(summary.epochs[1]?.failure?.category).toBe("profile_hash_mismatch");
    expect(summary.epochs[2]?.failure?.category).toBe("duplicate_epoch");
    expect(summary.epochs[3]?.failure?.category).toBe("schema_error");
    expect(formatDeploymentsHuman(summary)).toContain("FAIL 3 deployment record(s):");
  });
});

describe("#108 migration resource headroom comparison", () => {
  const baseSample = (
    epoch: string,
    overrides: Partial<MigrationResourceSample> = {},
  ): MigrationResourceSample => ({
    epoch,
    network: "Test SDF Network ; September 2015",
    protocol: 25,
    route: {
      assets: 2,
      sourceSwaps: 2,
      destinationAssets: 1,
      destinationSwaps: 0,
    },
    comparisons: [
      {
        resource: "instructions",
        used: 20_000_000,
        limit: 100_000_000,
        headroomPercent: 80,
        passes: true,
      },
      {
        resource: "memoryBytes",
        used: 10_000_000,
        limit: 41_943_040,
        headroomPercent: 76.158,
        passes: true,
      },
    ],
    ...overrides,
  });

  it("compares like-for-like epochs and measurements on the normal path", () => {
    const baseline = [baseSample("migration-dual-to-mkout-v1")];
    const candidate = [
      baseSample("migration-dual-to-mkout-v1", {
        comparisons: [
          {
            resource: "instructions",
            used: 18_000_000,
            limit: 100_000_000,
            headroomPercent: 82,
            passes: true,
          },
          {
            resource: "memoryBytes",
            used: 10_000_000,
            limit: 41_943_040,
            headroomPercent: 76.158,
            passes: true,
          },
        ],
      }),
    ];

    const report = compareMigrationSamples(baseline, candidate);
    expect(report.ok).toBe(true);
    expect(report.comparedEpochs).toBe(1);
    expect(report.incompatibleEpochs).toBe(0);
    expect(report.unmatchedEpochs).toBe(0);
    expect(report.epochs[0]?.measurements[0]).toMatchObject({
      resource: "instructions",
      status: "compared",
      usedDelta: -2_000_000,
      headroomDeltaPercent: 2,
    });
    expect(formatMigrationComparisonHuman(report)).toContain("PASS migration headroom comparison");
  });

  it("marks incompatible network settings and unmatched epochs instead of comparing unmatched data", () => {
    const baseline = [
      baseSample("migration-dual-to-mkout-v1"),
      baseSample("migration-only-baseline-v1"),
    ];
    const candidate = [
      baseSample("migration-dual-to-mkout-v1", {
        protocol: 26,
        comparisons: [
          {
            resource: "instructions",
            used: 18_000_000,
            limit: 120_000_000,
            headroomPercent: 85,
            passes: true,
          },
        ],
      }),
    ];

    const report = compareMigrationSamples(baseline, candidate);
    expect(report.ok).toBe(false);
    expect(report.incompatibleEpochs).toBe(1);
    expect(report.unmatchedEpochs).toBe(1);
    expect(report.epochs[0]?.status).toBe("incompatible_network_settings");
    expect(report.epochs[0]?.measurements).toEqual([]);
    expect(report.epochs[0]?.reasons.length).toBeGreaterThanOrEqual(2);
    expect(report.epochs[1]?.status).toBe("unmatched_epoch");
  });
});

describe("#111 testnet-fixture plan-only mode", () => {
  it("prints intended public operations and dependency checks without keys, accounts, or transactions", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "mierkhat-plan-"));
    try {
      await mkdir(resolve(rootDir, "contracts/artifacts"), { recursive: true });
      await mkdir(
        resolve(rootDir, "contracts/target/wasm32v1-none/release"),
        { recursive: true },
      );
      await mkdir(resolve(rootDir, "backend/sdk/src/generated"), {
        recursive: true,
      });

      for (const name of [
        "soroswap_pair",
        "soroswap_factory",
        "soroswap_router",
        "defindex_vault",
      ]) {
        await writeFile(
          resolve(rootDir, `contracts/artifacts/${name}.wasm`),
          `wasm-${name}`,
        );
      }
      const guardBytes = Buffer.from("wasm-mierkhat_guard");
      await writeFile(
        resolve(
          rootDir,
          "contracts/target/wasm32v1-none/release/mierkhat_guard.wasm",
        ),
        guardBytes,
      );
      await writeFile(
        resolve(rootDir, "backend/sdk/src/generated/spec.json"),
        "[]",
      );

      const plan = await buildFixturePlan({ rootDir });
      expect(plan.ok).toBe(true);
      expect(plan.mode).toBe("plan-only");
      expect(plan.requiresSigningKey).toBe(false);
      expect(plan.createsAccounts).toBe(false);
      expect(plan.submitsTransactions).toBe(false);
      expect(plan.dependencies.every((d) => d.ok)).toBe(true);
      expect(plan.operations.length).toBe(24);
      expect(formatFixturePlanHuman(plan)).toContain("PLAN-ONLY testnet fixture");

      // Purposeful artifact hash mismatch against existing state
      const statePath = resolve(rootDir, "fixture-state.json");
      await writeFile(
        statePath,
        JSON.stringify({
          artifacts: {
            mierkhat_guard: "f".repeat(64),
          },
          operations: {
            upload_soroswap_pair: { hash: "a".repeat(64), ledger: 100 },
          },
        }),
      );
      const mismatchPlan = await buildFixturePlan({ rootDir, statePath });
      expect(mismatchPlan.ok).toBe(false);
      const guardDep = mismatchPlan.dependencies.find(
        (d) => d.name === "mierkhat_guard",
      );
      expect(guardDep?.ok).toBe(false);
      expect(guardDep?.error).toContain("ArtifactChangedDuringFixture");
      expect(guardDep?.sha256).toBe(digest(guardBytes));
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("reports missing dependencies cleanly without creating keys", async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), "mierkhat-empty-"));
    try {
      const plan = await buildFixturePlan({ rootDir: emptyRoot });
      expect(plan.ok).toBe(false);
      expect(plan.dependencies.every((d) => !d.ok)).toBe(true);
      expect(plan.warnings.length).toBeGreaterThan(0);
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });
});

describe("#112 testnet-journey stage report", () => {
  it("emits a complete compact report when receipt verification succeeds", () => {
    const evidence: JourneyEvidenceLike = {
      network: "Test SDF Network ; September 2015",
      funded: true,
      operations: {
        faucet: { hash: "1".repeat(64), ledger: 101 },
        deposit: { hash: "2".repeat(64), ledger: 102 },
        exit: {
          hash: "3".repeat(64),
          ledger: 105,
          state: "succeeded",
          receipt: { received: "500000000" },
        },
      },
      completedAt: "2026-12-16T00:00:00.000Z",
      assertions: { settlementDeltaMatchesReceipt: true },
    };

    const report = buildJourneyStageReport(evidence);
    expect(report.complete).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.currentStage).toBe("completed");
    expect(report.stoppedAtStage).toBeNull();
    expect(report.transactions).toEqual({
      faucet: { hash: "1".repeat(64), ledger: 101 },
      deposit: { hash: "2".repeat(64), ledger: 102 },
      exit: { hash: "3".repeat(64), ledger: 105 },
    });
    expect(
      report.stages.find((s) => s.stage === "trustlines")?.status,
    ).toBe("skipped");
    expect(
      report.stages.find((s) => s.stage === "receipt_verification")?.status,
    ).toBe("completed");
  });

  it("produces a useful incomplete report when the journey stops before receipt verification", () => {
    const evidence: JourneyEvidenceLike = {
      network: "Test SDF Network ; September 2015",
      funded: true,
      operations: {
        faucet: { hash: "1".repeat(64), ledger: 101 },
        deposit: { hash: "2".repeat(64), ledger: 102 },
        exit: { hash: "3".repeat(64) },
      },
    };

    const report = buildJourneyStageReport(evidence, {
      error: "Unknown outcome " + "3".repeat(64),
      stoppedAtStage: "receipt_verification",
    });
    expect(report.complete).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.currentStage).toBe("receipt_verification");
    expect(report.stoppedAtStage).toBe("receipt_verification");
    expect(report.error).toContain("Unknown outcome");
    expect(report.transactions.faucet).toEqual({
      hash: "1".repeat(64),
      ledger: 101,
    });
    expect(report.transactions.deposit).toEqual({
      hash: "2".repeat(64),
      ledger: 102,
    });
    expect(report.transactions.exit).toEqual({ hash: "3".repeat(64) });
    expect(
      report.stages.find((s) => s.stage === "receipt_verification")?.status,
    ).toBe("failed");
  });
});
