import { describe, expect, it } from "vitest";
import { Transaction } from "@stellar/stellar-sdk";
import { inspectSigned } from "./submission.js";
import { sdkFixture } from "./test-fixture.js";
import { authDigest, verifySigned } from "./policy.js";
import { digest, intentHash } from "./codec.js";

describe("inspectSigned return fields", () => {
  it("preserves distinct meanings for all hashes, digests, reviewed body and public identifiers", () => {
    const f = sdkFixture();
    f.tx.sign(f.key);
    const signedXdr = f.tx.toXDR();

    const defaultInspected = inspectSigned(signedXdr, f.bundle);
    expect(defaultInspected.review.reviewId).toBeNull();

    const inspected = inspectSigned(signedXdr, f.bundle, "review-fixture-1");
    const expected = verifySigned(signedXdr, f.review, f.bundle);

    expect(inspected.environment).toBe(f.bundle.environment);
    expect(inspected.epoch).toBe(f.bundle.epoch);
    expect(inspected.signedXdr).toBe(signedXdr);
    expect(inspected.txHash).toBe(expected.txHash);
    expect(inspected.txHash).toBe(Buffer.from(f.tx.hash()).toString("hex"));
    expect(inspected.signedEnvelopeDigest).toBe(expected.signedEnvelopeDigest);

    const { review } = inspected;
    expect(review.reviewId).toBe("review-fixture-1");
    expect(review.draft).toEqual(f.draft);
    expect(review.profile).toEqual(f.bundle.profile);
    expect(review.transactionXdr).toBe(f.review.transactionXdr);
    expect(review.transactionXdr).not.toBe(inspected.signedXdr);

    const unsignedTx = new Transaction(
      review.transactionXdr,
      f.bundle.networkPassphrase,
    );
    expect(unsignedTx.signatures).toHaveLength(0);
    expect(Buffer.from(unsignedTx.hash()).toString("hex")).toBe(
      inspected.txHash,
    );

    expect(review.envelopeDigest).toBe(digest(unsignedTx.toEnvelope().toXDR()));
    expect(review.envelopeDigest).toBe(f.review.envelopeDigest);
    expect(review.envelopeDigest).not.toBe(inspected.signedEnvelopeDigest);

    expect(review.intentHash).toBe(intentHash(f.draft.intent));
    expect(review.profileHash).toBe(f.bundle.profileHash);
    expect(review.observedAuthDigest).toBe(authDigest(unsignedTx));
    expect(review.preparedLedger).toBe(0);
    expect(review.preparedTime).toBe("0");
    expect(review.expectedReceiveRaw).toBe(f.draft.intent.min_receive);
    expect(review.feeMaximumStroops).toBe(f.tx.fee);

    const publicIdentifiers = [
      inspected.txHash,
      inspected.signedEnvelopeDigest,
      review.envelopeDigest,
      review.intentHash,
      review.profileHash,
      review.observedAuthDigest,
      review.draft.intent.intent_id,
    ];
    for (const id of publicIdentifiers) {
      expect(id).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(new Set(publicIdentifiers).size).toBe(publicIdentifiers.length);
  });

  it("rejects tampered envelopes or mismatched bundle policies", () => {
    const f = sdkFixture();
    f.tx.sign(f.key);
    const otherBundle = sdkFixture(true).bundle;
    expect(() => inspectSigned(f.tx.toXDR(), otherBundle)).toThrow();
    expect(() => inspectSigned("not-valid-xdr", f.bundle)).toThrow();
  });
});
