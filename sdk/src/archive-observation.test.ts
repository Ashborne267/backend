import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  assertPublishableArchivalEvidence,
  evaluateArchiveObservation,
  publishArchiveEvidence,
} from "./archive-observation.js";

const hash = "a".repeat(64);
const network = "Test SDF Network ; September 2015";
const provider = "horizon-testnet.stellar.org";

it("confirms and publishes a valid archival observation without an invented receipt", async () => {
  const report = evaluateArchiveObservation({
    network,
    hash,
    createdAt: "2024-01-01T00:00:00Z",
    rpcStatus: "NOT_FOUND",
    provider,
    providerStatus: "found",
    observation: {
      state: "succeeded",
      hash,
      ledger: 12345,
      actualFee: "100",
      provider,
      observedAt: "2026-01-01T00:00:00Z",
      rawStatus: "SUCCESS",
    },
  });

  expect(report.outcome).toBe("confirmed_archival_evidence");
  expect(report.publishable).toBe(true);
  expect(report.inconclusiveReason).toBeUndefined();
  expect(() => assertPublishableArchivalEvidence(report)).not.toThrow();

  const dir = await mkdtemp(join(tmpdir(), "archive-ok-"));
  try {
    const out = join(dir, "archive-observation.json");
    await publishArchiveEvidence(out, report);
    const written = JSON.parse(await readFile(out, "utf8"));
    expect(written.outcome).toBe("confirmed_archival_evidence");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("distinguishes an unreachable provider from an absent ledger key and refuses publishing", async () => {
  const unreachable = evaluateArchiveObservation({
    network,
    hash,
    rpcStatus: "NOT_FOUND",
    provider,
    providerStatus: "unreachable",
    providerError: "HTTP 503",
  });
  expect(unreachable.outcome).toBe("inconclusive");
  expect(unreachable.inconclusiveReason).toBe("provider_unreachable");
  expect(unreachable.publishable).toBe(false);

  const absent = evaluateArchiveObservation({
    network,
    hash,
    rpcStatus: "NOT_FOUND",
    provider,
    providerStatus: "absent",
    observation: {
      state: "unknown",
      hash,
      observedAt: "2026-01-01T00:00:00Z",
      rawStatus: "NOT_FOUND",
    },
  });
  expect(absent.outcome).toBe("inconclusive");
  expect(absent.inconclusiveReason).toBe("absent_ledger_key");
  expect(absent.publishable).toBe(false);

  const dir = await mkdtemp(join(tmpdir(), "archive-inconclusive-"));
  try {
    for (const sample of [unreachable, absent]) {
      const out = join(dir, "should-not-exist.json");
      await expect(publishArchiveEvidence(out, sample)).rejects.toThrow(
        "InconclusiveArchiveObservation",
      );
      await expect(readFile(out, "utf8")).rejects.toThrow();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
