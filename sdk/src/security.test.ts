import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  Keypair,
  decodeAddressToMuxedAccount,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { ExitController } from "./controller.js";
import {
  MierkhatError,
  formatAmount,
  I128_MAX,
  parseAmount,
  parseDisplayAmount,
  rawAmount,
} from "./amount.js";
import {
  digest,
  hex,
  intentScVal,
  jsonSafe,
  nativeProfile,
  profileScVal,
  spec,
  unhex,
} from "./codec.js";
import {
  DEPLOYMENT_VALIDATION_ERRORS,
  authDigest,
  describeDeploymentValidationError,
  validateBundle,
  validateIntent,
  verifyReview,
  verifySigned,
  txV1,
  decodeEnvelope,
  verifyEnvelopePolicy,
} from "./policy.js";
import {
  SyntheticClockLedger,
  deterministicKeypair,
  sdkFixture,
} from "./test-fixture.js";
import type { WalletAdapter } from "./model.js";
describe("R16 amounts", () => {
  it("preserves unsafe JS integers and exact decimals", () => {
    expect(parseAmount("900719925.4740993", 7)).toBe("9007199254740993");
    expect(formatAmount("9007199254740993", 7)).toBe("900719925.4740993");
    expect(rawAmount(I128_MAX.toString())).toBe(I128_MAX);
  });
  it.each(["1e6", "1,000", "-1", "+1", "01", "1.", "NaN", "0", "1.00000001"])(
    "rejects ambiguous %s",
    (value) => expect(() => parseAmount(value, 7)).toThrow(),
  );
  it("bounds raw integers", () => {
    expect(() => rawAmount((I128_MAX + 1n).toString())).toThrow();
    expect(() => rawAmount(" 1")).toThrow();
  });
  it("supports zero-capable read-only display parsing without changing parseAmount", () => {
    expect(parseDisplayAmount("0", 7)).toBe("0");
    expect(BigInt(parseDisplayAmount("0.0000000", 7))).toBe(0n);
    expect(parseDisplayAmount("0", 0)).toBe("0");
    expect(parseDisplayAmount("900719925.4740993", 7)).toBe("9007199254740993");
    expect(BigInt(parseDisplayAmount("900719925.4740993", 7))).toBe(
      9007199254740993n,
    );
    expect(parseDisplayAmount("0.0000001", 7)).toBe("1");
    expect(BigInt(parseDisplayAmount(formatAmount(I128_MAX.toString(), 7), 7))).toBe(
      I128_MAX,
    );
    expect(() => parseAmount("0", 7)).toThrow("Zero");
    expect(() => parseAmount("0.00", 7)).toThrow("Zero");
    expect(() => parseDisplayAmount("0.00000001", 7)).toThrow("Precision");
    expect(() => parseDisplayAmount("0.0", 0)).toThrow("Precision");
    for (const bad of ["1,000", "0,00", "1_000", "1 000", "1.000,50", "-0"]) {
      expect(() => parseDisplayAmount(bad, 7)).toThrow("BadAmount");
    }
    expect(() =>
      parseDisplayAmount(formatAmount((I128_MAX + 1n).toString(), 7), 7),
    ).toThrow();
  });
});
describe("R03/R15 envelope policy", () => {
  it("enforces the configured total fee ceiling including Soroban resource fees", () => {
    const f = sdkFixture();
    const body = txV1(f.tx);
    for (const fee of [
      Number(f.bundle.feeCeilingStroops),
      Number(f.bundle.feeCeilingStroops) + 1,
    ]) {
      const tx = new Transaction(
        xdr.TransactionEnvelope.envelopeTypeTx(
          new xdr.TransactionV1Envelope({
            tx: new xdr.Transaction({ ...body, fee }),
            signatures: [],
          }),
        ),
        f.bundle.networkPassphrase,
      );
      if (fee === Number(f.bundle.feeCeilingStroops))
        expect(() => verifyEnvelopePolicy(tx, f.draft, f.bundle)).not.toThrow();
      else
        expect(() => verifyEnvelopePolicy(tx, f.draft, f.bundle)).toThrow(
          "FeeCeiling",
        );
    }
  });
  it("verifies source root auth and exact signature bytes", () => {
    const f = sdkFixture();
    expect(verifyReview(f.review, f.draft, f.bundle, f.ledger)).toEqual(
      f.review,
    );
    f.tx.sign(f.key);
    const a = verifySigned(f.tx.toXDR(), f.review, f.bundle);
    expect(a.txHash).toBe(hex(f.tx.hash()));
    expect(a.signedEnvelopeDigest).not.toBe(f.review.envelopeDigest);
    const wrongHint = f.key
      .signatureHint()
      .map((v, n) => (n === 0 ? v ^ 255 : v));
    const envelope = f.tx.toEnvelope();
    if (envelope.type !== "envelopeTypeTx") throw Error("fixture");
    const altered = new Transaction(
      xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: envelope.v1.tx,
          signatures: [
            new xdr.DecoratedSignature({
              hint: wrongHint,
              signature: f.tx.signatures[0]!.signature,
            }),
          ],
        }),
      ),
      f.bundle.networkPassphrase,
    );
    expect(() => verifySigned(altered.toXDR(), f.review, f.bundle)).toThrow(
      "Signature",
    );
  });
  it("rejects fee/source/sequence/resources/operation mutation from wallet", () => {
    const f = sdkFixture();
    const body = txV1(f.tx);
    for (const patch of [
      { fee: 2000 },
      { memo: xdr.Memo.memoText("changed") },
      { seqNum: 99n },
      {
        sourceAccount: decodeAddressToMuxedAccount(
          Keypair.random().publicKey(),
        ),
      },
      { operations: [...body.operations, ...body.operations] },
      { ext: xdr.TransactionExt.v0() },
    ]) {
      const env = xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({ ...body, ...patch }),
          signatures: [],
        }),
      );
      const tx = new Transaction(env, f.bundle.networkPassphrase);
      tx.sign(f.key);
      expect(() => verifySigned(tx.toXDR(), f.review, f.bundle)).toThrow();
    }
  });
  it("rejects every altered bound and domain", () => {
    const f = sdkFixture();
    for (const patch of [
      { shares: "2" },
      { min_receive: "2" },
      { min_withdraw: ["2"] },
      { min_swap: ["2"] },
      { schema: 2 },
      { network_id: "09".repeat(32) },
      { profile_hash: "09".repeat(32) },
      { guard: f.bundle.profile.vault.address },
      { owner: Keypair.random().publicKey() },
      { recipient: f.bundle.guard },
      { valid_before_time: "1121" },
      { valid_before_ledger: 125 },
      { intent_id: "09".repeat(32) },
    ]) {
      const d = structuredClone(f.draft);
      Object.assign(d.intent, patch);
      expect(() => verifyReview(f.review, d, f.bundle, f.ledger)).toThrow();
    }
  });
  it("rejects stale and expired reviews via independent clock and sequence advancement", () => {
    const f = sdkFixture(false, { key: deterministicKeypair("review-clock") });
    // Advance only timestamp -> stale review even though sequence is unchanged
    const timeOnly = new SyntheticClockLedger(f.ledger);
    const staleLedger = timeOnly.advanceTime(21);
    expect(staleLedger.sequence).toBe(f.ledger.sequence);
    expect(() =>
      verifyReview(f.review, f.draft, f.bundle, staleLedger),
    ).toThrow();

    // Advance only sequence -> ledger-expired even though timestamp is unchanged
    const seqOnly = new SyntheticClockLedger(f.ledger);
    const expiredLedger = seqOnly.advanceSequence(24);
    expect(expiredLedger.timestamp).toBe(f.ledger.timestamp);
    expect(() =>
      verifyReview(f.review, f.draft, f.bundle, expiredLedger),
    ).toThrow();

    // Advance both independently past valid_before_time
    const both = new SyntheticClockLedger(f.ledger);
    both.advanceSequence(10);
    both.advanceTime(120);
    expect(() =>
      verifyReview(f.review, f.draft, f.bundle, both.snapshot()),
    ).toThrow();
  });
});
describe("R01/R02 late async results", () => {
  it("discards stale prepare results", async () => {
    const f = sdkFixture(),
      c = new ExitController();
    c.setDraft(f.draft);
    let release!: (r: typeof f.review) => void;
    const p = c.prepare(() => new Promise((r) => (release = r)));
    c.invalidate();
    release(f.review);
    expect(await p).toBeUndefined();
  });
  it("discards a signature after leaving review and blocks a second prompt", async () => {
    const f = sdkFixture(),
      c = new ExitController();
    c.setDraft(f.draft);
    let release!: (v: string) => void;
    let opened!: (v: void) => void;
    const promptOpened = new Promise<void>((r) => (opened = r));
    const wallet: WalletAdapter = {
      identity: async () => ({
        address: f.key.publicKey(),
        networkPassphrase: f.bundle.networkPassphrase,
      }),
      sign: async () => {
        opened();
        return new Promise((r) => (release = r));
      },
    };
    const p = c.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    await promptOpened;
    c.invalidate();
    const other = new ExitController();
    other.setDraft(f.draft);
    await expect(
      other.signExit(
        f.review,
        f.bundle,
        wallet,
        async () => f.ledger,
        async () => {},
      ),
    ).rejects.toThrow("PromptOpen");
    f.tx.sign(f.key);
    release(f.tx.toXDR());
    expect(await p).toBeUndefined();
  });
  it("keeps independent review lifecycles for two owners when one identity changes", async () => {
    const ownerA = sdkFixture(),
      ownerB = sdkFixture(),
      nextOwnerA = sdkFixture();
    const controllerA = new ExitController(),
      controllerB = new ExitController();
    controllerA.setDraft(ownerA.draft);
    controllerB.setDraft(ownerB.draft);

    let releasePrepareA!: (r: typeof ownerA.review) => void;
    let releasePrepareB!: (r: typeof ownerB.review) => void;
    const prepareA = controllerA.prepare(
      () => new Promise((r) => (releasePrepareA = r)),
    );
    const prepareB = controllerB.prepare(
      () => new Promise((r) => (releasePrepareB = r)),
    );

    // Changing owner A's draft/identity invalidates A's pending preparation without affecting B.
    controllerA.setDraft(nextOwnerA.draft);
    releasePrepareA(ownerA.review);
    releasePrepareB(ownerB.review);
    expect(await prepareA).toBeUndefined();
    expect(await prepareB).toEqual(ownerB.review);

    // Exercise a deferred wallet prompt for owner A while owner B signs independently.
    controllerA.setDraft(ownerA.draft);
    let currentOwnerA = ownerA.key.publicKey();
    let signCallsA = 0;
    let openedA!: () => void;
    const promptOpenedA = new Promise<void>((r) => (openedA = r));
    let releaseSignA!: (v: string) => void;
    const walletA: WalletAdapter = {
      identity: async () => ({
        address: currentOwnerA,
        networkPassphrase: ownerA.bundle.networkPassphrase,
      }),
      sign: async () => {
        signCallsA++;
        openedA();
        return new Promise((r) => (releaseSignA = r));
      },
    };
    const walletB: WalletAdapter = {
      identity: async () => ({
        address: ownerB.key.publicKey(),
        networkPassphrase: ownerB.bundle.networkPassphrase,
      }),
      sign: async () => {
        ownerB.tx.sign(ownerB.key);
        return ownerB.tx.toXDR();
      },
    };

    const signA = controllerA.signExit(
      ownerA.review,
      ownerA.bundle,
      walletA,
      async () => ownerA.ledger,
      async () => {},
    );
    await promptOpenedA;

    // A second prompt for owner A is blocked while the first is open, while owner B succeeds.
    await expect(
      controllerA.signExit(
        ownerA.review,
        ownerA.bundle,
        walletA,
        async () => ownerA.ledger,
        async () => {},
      ),
    ).rejects.toThrow("PromptOpen");
    const signedB = await controllerB.signExit(
      ownerB.review,
      ownerB.bundle,
      walletB,
      async () => ownerB.ledger,
      async () => {},
    );
    expect(signedB?.txHash).toBe(hex(ownerB.tx.hash()));

    currentOwnerA = nextOwnerA.key.publicKey();
    controllerA.invalidate();
    ownerA.tx.sign(ownerA.key);
    releaseSignA(ownerA.tx.toXDR());
    expect(await signA).toBeUndefined();
    expect(signCallsA).toBe(1);
  });
  it("releases the prompt reservation after wallet rejection so a later prompt can acquire it without reload", async () => {
    const f = sdkFixture(),
      c = new ExitController();
    c.setDraft(f.draft);
    let signCalls = 0;
    let opened!: () => void;
    let promptOpened = new Promise<void>((r) => (opened = r));
    let rejectSign!: (err: Error) => void;
    let mode: "reject" | "sign" = "reject";
    const wallet: WalletAdapter = {
      identity: async () => ({
        address: f.key.publicKey(),
        networkPassphrase: f.bundle.networkPassphrase,
      }),
      sign: async () => {
        signCalls++;
        if (mode === "reject") {
          opened();
          return new Promise((_, rej) => (rejectSign = rej));
        }
        f.tx.sign(f.key);
        return f.tx.toXDR();
      },
    };

    const first = c.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    await promptOpened;
    await expect(
      c.signExit(
        f.review,
        f.bundle,
        wallet,
        async () => f.ledger,
        async () => {},
      ),
    ).rejects.toThrow("PromptOpen");

    rejectSign(new Error("UserRejected"));
    await expect(first).rejects.toThrow("UserRejected");

    // Invalidation + deferred rejection cannot revive the review or leave the reservation stuck.
    promptOpened = new Promise<void>((r) => (opened = r));
    const invalidated = c.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    await promptOpened;
    c.invalidate();
    rejectSign(new Error("UserRejected"));
    await expect(invalidated).rejects.toThrow("UserRejected");

    mode = "sign";
    c.setDraft(f.draft);
    const recovered = await c.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    expect(recovered?.txHash).toBe(hex(f.tx.hash()));
    expect(signCalls).toBe(3);
  });
});

describe("compiled ABI vectors", () => {
  it("round trips Rust profile, intent and receipt XDR byte for byte", () => {
    const vector = JSON.parse(
      readFileSync(new URL("../fixtures/host.json", import.meta.url), "utf8"),
    );
    for (const [name, key] of [
      ["RouteProfile", "profile_xdr_hex"],
      ["ExitIntent", "intent_xdr_hex"],
      ["ExitReceipt", "receipt_xdr_hex"],
    ]) {
      const bytes = unhex(vector[key!]);
      const value = xdr.ScVal.fromXDR(bytes);
      const type = xdr.ScSpecTypeDef.scSpecTypeUdt(
        new xdr.ScSpecTypeUdt({ name: name! }),
      );
      expect(
        hex(spec.nativeToScVal(spec.scValToNative(value, type), type).toXDR()),
      ).toBe(vector[key!]);
    }
  });
  it("verifies the actual testnet simulation source-account auth fixture", () => {
    const vector = JSON.parse(
      readFileSync(
        new URL("../fixtures/testnet-auth.json", import.meta.url),
        "utf8",
      ),
    );
    const bundle = { ...vector.bundle, enabled: true, reviewed: true };
    const draft = {
      environment: bundle.environment,
      epoch: bundle.epoch,
      revision: 1,
      intent: vector.authFixture.intent,
    };
    const tx = decodeEnvelope(
      vector.authFixture.unsignedXdr,
      bundle.networkPassphrase,
    );
    expect(() => verifyEnvelopePolicy(tx, draft, bundle)).not.toThrow();
    expect(authDigest(tx)).toBe(vector.authFixture.observedAuthDigest);
  });
});

it("rejects an old review when the deployment epoch changes with the same contract IDs", () => {
  const f = sdkFixture();
  expect(() =>
    verifyReview(
      f.review,
      f.draft,
      { ...f.bundle, epoch: "new-epoch" },
      f.ledger,
    ),
  ).toThrow("DraftDomain");
});

describe("review expiry equality boundaries (#95)", () => {
  it("accepts the last valid ledger and rejects the first expired or stale ledger through verifyReview", () => {
    const f = sdkFixture();
    const lastFreshLedger = {
      sequence: f.review.preparedLedger + 4,
      timestamp: String(BigInt(f.review.preparedTime) + 20n),
    };
    expect(verifyReview(f.review, f.draft, f.bundle, lastFreshLedger)).toEqual(
      f.review,
    );
    expect(() =>
      verifyReview(f.review, f.draft, f.bundle, {
        ...lastFreshLedger,
        sequence: f.review.preparedLedger + 5,
      }),
    ).toThrow("StaleQuote");
    expect(() =>
      verifyReview(f.review, f.draft, f.bundle, {
        ...lastFreshLedger,
        timestamp: String(BigInt(f.review.preparedTime) + 21n),
      }),
    ).toThrow("StaleQuote");

    const nearExpiryReview = {
      ...f.review,
      preparedLedger: 120,
      preparedTime: "1100",
    };
    const lastAcceptedExpiry = {
      sequence: f.draft.intent.valid_before_ledger - 1,
      timestamp: String(BigInt(f.draft.intent.valid_before_time) - 1n),
    };
    expect(() =>
      validateIntent(f.draft, f.bundle, lastAcceptedExpiry),
    ).not.toThrow();
    expect(
      verifyReview(nearExpiryReview, f.draft, f.bundle, lastAcceptedExpiry),
    ).toEqual(nearExpiryReview);

    const firstRejectedLedger = {
      sequence: f.draft.intent.valid_before_ledger,
      timestamp: lastAcceptedExpiry.timestamp,
    };
    expect(() =>
      validateIntent(f.draft, f.bundle, firstRejectedLedger),
    ).toThrow("Expired");
    expect(() =>
      verifyReview(nearExpiryReview, f.draft, f.bundle, firstRejectedLedger),
    ).toThrow("Expired");

    const firstRejectedTime = {
      sequence: lastAcceptedExpiry.sequence,
      timestamp: f.draft.intent.valid_before_time,
    };
    expect(() =>
      validateIntent(f.draft, f.bundle, firstRejectedTime),
    ).toThrow("Expired");
    expect(() =>
      verifyReview(nearExpiryReview, f.draft, f.bundle, firstRejectedTime),
    ).toThrow("Expired");
  });
});

describe("deployment validation error descriptions (#94)", () => {
  it("distinguishes malformed bundle, unsupported epoch, and network mismatch without changing policy", () => {
    const f = sdkFixture();

    const capture = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return describeDeploymentValidationError(error);
      }
      throw new Error("Expected validation error");
    };

    const malformedSchema = capture(() =>
      validateBundle({ ...f.bundle, profile: null }),
    );
    expect(malformedSchema).toEqual(
      DEPLOYMENT_VALIDATION_ERRORS.MalformedBundle,
    );
    expect(malformedSchema?.category).toBe("malformed_bundle");

    const malformedTokens = capture(() =>
      validateBundle({ ...f.bundle, tokens: [f.bundle.tokens[0]!] }),
    );
    expect(malformedTokens?.category).toBe("malformed_bundle");
    expect(malformedTokens?.code).toBe("TokenMetadata");

    const disabledEpoch = capture(() =>
      validateBundle({ ...f.bundle, enabled: false }),
    );
    expect(disabledEpoch?.category).toBe("unsupported_epoch");
    expect(disabledEpoch?.code).toBe("DeploymentDisabled");

    const changedEpoch = capture(() =>
      validateIntent(f.draft, { ...f.bundle, epoch: "next-epoch" }),
    );
    expect(changedEpoch?.category).toBe("unsupported_epoch");
    expect(changedEpoch?.code).toBe("DraftDomain");

    const wrongNetworkDomain = capture(() =>
      validateIntent(
        {
          ...f.draft,
          intent: { ...f.draft.intent, network_id: "00".repeat(32) },
        },
        f.bundle,
      ),
    );
    expect(wrongNetworkDomain?.category).toBe("network_mismatch");
    expect(wrongNetworkDomain?.code).toBe("WrongDomain");

    expect(
      describeDeploymentValidationError(
        new MierkhatError("RpcNetwork", "network.wrong"),
      )?.category,
    ).toBe("network_mismatch");
    expect(
      describeDeploymentValidationError(new Error("unrelated")),
    ).toBeUndefined();
  });
});
