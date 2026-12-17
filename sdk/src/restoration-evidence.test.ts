import { expect, it } from "vitest";
import {
  reconcileProviderObservations,
  restorationEvidence,
  verifyRestorationAttempt,
} from "./restoration-evidence.js";
import { Transaction, xdr } from "@stellar/stellar-sdk";
import { restorationKeys, type SetupReview } from "./live.js";
import { digest } from "./codec.js";
import { sdkFixture } from "./test-fixture.js";
import { bundleSchema } from "./model.js";
import { txV1 } from "./policy.js";
import registry from "../deployments/index.json" with { type: "json" };
import fixture from "../fixtures/testnet-restore.json" with { type: "json" };
const identity = { network: "testnet", epoch: "epoch-a", guard: "guard-a", guardWasmHash: "code-a", profileHash: "profile-a" };
const live = { ledger: 100, entries: [{ key: "instance-a", status: "live", liveUntilLedger: 120 }] };
const missing = { ledger: 121, entries: [{ key: "instance-a", status: "missing_requires_archive_verification", liveUntilLedger: null }] };
const prior = { ...identity, ...restorationEvidence(identity, live, undefined) };
it("requires a recorded live TTL and actual expiry before marking an absent key", () => {
  expect(restorationEvidence(identity, missing, undefined).allMissingKeysHaveExpiryWitnesses).toBe(false);
  expect(restorationEvidence(identity, { ...missing, ledger: 120 }, prior).expiredKeys).toEqual([]);
  expect(restorationEvidence(identity, missing, prior).expiredKeys).toEqual(["instance-a"]);
  expect(restorationEvidence(identity, live, prior).allMissingKeysHaveExpiryWitnesses).toBe(false);
});
it("retains expiry witnesses through repeated missing observations", () => {
  const first = { ...identity, ...restorationEvidence(identity, missing, prior) };
  expect(restorationEvidence(identity, { ...missing, ledger: 122 }, first).allMissingKeysHaveExpiryWitnesses).toBe(true);
});
it("rejects changed network, epoch, executable, profile and ledger rollback", () => {
  for (const key of Object.keys(identity)) {
    expect(restorationEvidence({ ...identity, [key]: "changed" }, missing, prior).expiredKeys).toEqual([]);
  }
  expect(restorationEvidence(identity, { ...missing, ledger: 90 }, prior).expiryWitnesses).toEqual([]);
  expect(restorationEvidence(identity, missing, { ...prior, expiryWitnesses: "corrupt" }).expiredKeys).toEqual([]);
});
it("does not let a witnessed key prove unrelated absence or an extended TTL", () => {
  const extended = { ...identity, ...restorationEvidence(identity, {
    ...live, entries: [{ ...live.entries[0]!, liveUntilLedger: 200 }],
  }, prior) };
  expect(restorationEvidence(identity, missing, extended).expiredKeys).toEqual([]);
  const other = { ...missing, entries: [...missing.entries, { key: "never-seen", status: "missing", liveUntilLedger: null }] };
  expect(restorationEvidence(identity, other, prior).allMissingKeysHaveExpiryWitnesses).toBe(false);
});

it("resumes only the exact signed restoration with matching identity and expired footprint", () => {
  const bundle = bundleSchema.parse(registry[0]);
  const body = txV1(new Transaction(fixture.signedXdr, bundle.networkPassphrase));
  if (body.ext.type !== "sorobanData") throw Error("Fixture footprint missing");
  // The historical restore ran while entries were live and has an empty
  // footprint. Build a controlled signed case for a genuinely nonempty one.
  const ledgerKey = restorationKeys(bundle)[0]!, key = ledgerKey.toXDR("base64");
  const owner = sdkFixture().key;
  const data = body.ext.sorobanData;
  const unsigned = new Transaction(xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({
    tx: new xdr.Transaction({ ...body, sourceAccount: xdr.MuxedAccount.keyTypeEd25519(owner.rawPublicKey()),
      ext: xdr.TransactionExt.sorobanData(new xdr.SorobanTransactionData({ ...data,
        resources: new xdr.SorobanResources({ ...data.resources,
          footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [ledgerKey] }),
        }),
      })),
    }), signatures: [],
  })), bundle.networkPassphrase);
  const review = structuredClone(fixture.review) as SetupReview;
  review.draft.owner = owner.publicKey(); review.transactionXdr = unsigned.toXDR();
  review.envelopeDigest = digest(unsigned.toEnvelope().toXDR());
  unsigned.sign(owner);
  const evidence = {
    network: bundle.networkPassphrase, epoch: bundle.epoch, guard: bundle.guard,
    guardWasmHash: bundle.guardWasmHash, profileHash: bundle.profileHash,
    before: { ledger: 121, entries: [{ key, status: "missing", liveUntilLedger: null }] },
    expiryWitnesses: [{ key, observedLiveLedger: 100, liveUntilLedger: 120 }],
  };
  const attempt = { signedXdr: unsigned.toXDR(), hash: Buffer.from(unsigned.hash()).toString("hex"), review, evidence };
  expect(verifyRestorationAttempt(attempt, bundle).signedXdr).toBe(attempt.signedXdr);
  for (const changed of [
    { ...attempt, hash: "00".repeat(32) },
    { ...attempt, signedXdr: "invalid" },
    { ...attempt, evidence: { ...evidence, epoch: "another-epoch" } },
    { ...attempt, evidence: { ...evidence, expiryWitnesses: [] } },
    { ...attempt, evidence: { ...evidence, before: { ledger: 121, entries: [{ key: "unrelated", status: "missing", liveUntilLedger: null }] }, expiryWitnesses: [{ key: "unrelated", observedLiveLedger: 100, liveUntilLedger: 120 }] } },
  ]) expect(() => verifyRestorationAttempt(changed, bundle)).toThrow();
});

it("reports bounded diagnostic reasons, identifies expired witnesses, and redacts private input", () => {
  expect(restorationEvidence(identity, live, undefined).reason).toBe("live_entries");

  const missingNoPrior = restorationEvidence(identity, missing, undefined);
  expect(missingNoPrior.reason).toBe("missing_ledger");
  expect(missingNoPrior.diagnostic).toEqual({
    reason: "missing_ledger",
    expiredWitnesses: [],
    missingCount: 1,
    expiredCount: 0,
  });

  // Controlled ledger progression: not yet expired at 120, then witnessed expiry at 121.
  const notYetExpired = restorationEvidence(identity, { ...missing, ledger: 120 }, prior);
  expect(notYetExpired.reason).toBe("missing_ledger");
  expect(notYetExpired.allMissingKeysHaveExpiryWitnesses).toBe(false);
  expect(notYetExpired.diagnostic.expiredWitnesses).toEqual([]);

  const expired = restorationEvidence(identity, missing, prior);
  expect(expired.reason).toBe("witnessed_expiry");
  expect(expired.diagnostic).toEqual({
    reason: "witnessed_expiry",
    expiredWitnesses: [{ key: "instance-a", observedLiveLedger: 100, liveUntilLedger: 120 }],
    missingCount: 1,
    expiredCount: 1,
  });

  // Profile mismatch redacts private/untrusted prior values.
  const privatePrior = { ...prior, profileHash: "secret-profile-hash-value", privateNote: "secret-token" };
  const mismatch = restorationEvidence(identity, missing, privatePrior);
  expect(mismatch.reason).toBe("profile_mismatch");
  expect(mismatch.allMissingKeysHaveExpiryWitnesses).toBe(false);
  expect(mismatch.diagnostic.expiredWitnesses).toEqual([]);
  expect(JSON.stringify(mismatch)).not.toContain("secret-profile-hash-value");
  expect(JSON.stringify(mismatch)).not.toContain("secret-token");

  // Ledger rollback is classified as missing_ledger and cannot complete restoration.
  const rollback = restorationEvidence(identity, { ...missing, ledger: 90 }, prior);
  expect(rollback.reason).toBe("missing_ledger");
  expect(rollback.allMissingKeysHaveExpiryWitnesses).toBe(false);
});

it("retains separate valid witnesses for two pinned entries across overlapping ledger progression", () => {
  const step100 = {
    ...identity,
    ...restorationEvidence(
      identity,
      {
        ledger: 100,
        entries: [
          { key: "instance-a", status: "live", liveUntilLedger: 120 },
          { key: "code-a", status: "live", liveUntilLedger: 150 },
        ],
      },
      undefined,
    ),
  };
  expect(step100.expiredKeys).toEqual([]);
  expect(step100.allMissingKeysHaveExpiryWitnesses).toBe(false);
  expect(step100.expiryWitnesses).toEqual([
    { key: "instance-a", observedLiveLedger: 100, liveUntilLedger: 120 },
    { key: "code-a", observedLiveLedger: 100, liveUntilLedger: 150 },
  ]);

  // At ledger 121, instance-a has expired while code-a is still live.
  const step121 = {
    ...identity,
    ...restorationEvidence(
      identity,
      {
        ledger: 121,
        entries: [
          { key: "instance-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
          { key: "code-a", status: "live", liveUntilLedger: 150 },
        ],
      },
      step100,
    ),
  };
  expect(step121.expiredKeys).toEqual(["instance-a"]);
  expect(step121.allMissingKeysHaveExpiryWitnesses).toBe(true);
  expect(step121.expiryWitnesses).toEqual([
    { key: "instance-a", observedLiveLedger: 100, liveUntilLedger: 120 },
    { key: "code-a", observedLiveLedger: 121, liveUntilLedger: 150 },
  ]);

  // At ledger 140, an inconclusive missing observation for code-a (<= 150) must not count as expired.
  const step140 = {
    ...identity,
    ...restorationEvidence(
      identity,
      {
        ledger: 140,
        entries: [
          { key: "instance-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
          { key: "code-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
        ],
      },
      step121,
    ),
  };
  expect(step140.expiredKeys).toEqual(["instance-a"]);
  expect(step140.allMissingKeysHaveExpiryWitnesses).toBe(false);

  // At ledger 151, both entries are past their respective liveUntilLedgers.
  const step151 = {
    ...identity,
    ...restorationEvidence(
      identity,
      {
        ledger: 151,
        entries: [
          { key: "instance-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
          { key: "code-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
        ],
      },
      step140,
    ),
  };
  expect(step151.expiredKeys).toEqual(["instance-a", "code-a"]);
  expect(step151.allMissingKeysHaveExpiryWitnesses).toBe(true);
  expect(step151.expiryWitnesses).toEqual([
    { key: "instance-a", observedLiveLedger: 100, liveUntilLedger: 120 },
    { key: "code-a", observedLiveLedger: 121, liveUntilLedger: 150 },
  ]);

  // At ledger 160, restoring only instance-a updates its witness without clearing code-a's expiry witness.
  const step160 = {
    ...identity,
    ...restorationEvidence(
      identity,
      {
        ledger: 160,
        entries: [
          { key: "instance-a", status: "live", liveUntilLedger: 260 },
          { key: "code-a", status: "missing_requires_archive_verification", liveUntilLedger: null },
        ],
      },
      step151,
    ),
  };
  expect(step160.expiredKeys).toEqual(["code-a"]);
  expect(step160.allMissingKeysHaveExpiryWitnesses).toBe(true);
  expect(step160.expiryWitnesses).toEqual([
    { key: "instance-a", observedLiveLedger: 160, liveUntilLedger: 260 },
    { key: "code-a", observedLiveLedger: 121, liveUntilLedger: 150 },
  ]);

  // Once both entries are live at ledger 161, historical expired witnesses do not mark a live snapshot as expired.
  const step161 = restorationEvidence(
    identity,
    {
      ledger: 161,
      entries: [
        { key: "instance-a", status: "live", liveUntilLedger: 260 },
        { key: "code-a", status: "live", liveUntilLedger: 261 },
      ],
    },
    step151,
  );
  expect(step161.expiredKeys).toEqual([]);
  expect(step161.allMissingKeysHaveExpiryWitnesses).toBe(false);
});

it("records supported ledger windows, separates provider disagreements, and stays inconclusive without agreement", () => {
  const agreed = reconcileProviderObservations([
    {
      provider: "rpc-primary",
      status: "ok",
      ledgerWindow: { earliestLedger: 90, latestLedger: 121 },
      snapshot: missing,
    },
    {
      provider: "rpc-secondary",
      status: "ok",
      ledgerWindow: { earliestLedger: 95, latestLedger: 121 },
      snapshot: missing,
    },
  ]);
  expect(agreed.agreement).toBe("agreed");
  expect(agreed.inconclusive).toBe(false);
  expect(agreed.providerDisagreements).toEqual([]);
  expect(agreed.providerObservations.map((o) => o.ledgerWindow)).toEqual([
    { earliestLedger: 90, latestLedger: 121 },
    { earliestLedger: 95, latestLedger: 121 },
  ]);

  const disagreed = reconcileProviderObservations([
    {
      provider: "rpc-primary",
      status: "ok",
      ledgerWindow: { earliestLedger: 90, latestLedger: 121 },
      snapshot: missing,
    },
    {
      provider: "rpc-secondary",
      status: "ok",
      ledgerWindow: { earliestLedger: 90, latestLedger: 121 },
      snapshot: {
        ledger: 121,
        entries: [{ key: "instance-a", status: "live", liveUntilLedger: 150 }],
      },
    },
  ]);
  expect(disagreed.agreement).toBe("disagreed");
  expect(disagreed.inconclusive).toBe(true);
  expect(disagreed.inconclusiveReason).toBe("provider_disagreement");
  expect(disagreed.providerDisagreements).toHaveLength(1);
  expect(disagreed.providerDisagreements[0]!.reason).toBe("status_mismatch");

  const unavailable = reconcileProviderObservations([
    {
      provider: "rpc-primary",
      status: "ok",
      ledgerWindow: { earliestLedger: 90, latestLedger: 121 },
      snapshot: missing,
    },
    {
      provider: "rpc-secondary",
      status: "unreachable",
      ledgerWindow: { earliestLedger: null, latestLedger: null },
      error: "timeout",
    },
  ]);
  expect(unavailable.agreement).toBe("unavailable");
  expect(unavailable.inconclusive).toBe(true);
  expect(unavailable.inconclusiveReason).toBe("no_provider_agreement");
  expect(unavailable.providerDisagreements).toEqual([]);
});
