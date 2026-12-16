import { MierkhatError } from "./amount.js";
import { Transaction, xdr } from "@stellar/stellar-sdk";
import {
  decodeEnvelope,
  verifySigned,
  authDigest,
  txV1,
  verifyEnvelopePolicy,
} from "./policy.js";
import { digest, intentHash, jsonSafe, spec, decodeIntent } from "./codec.js";
import {
  intentSchema,
  type DeploymentBundle,
  type ExitDraft,
  type Review,
  type SignedAttempt,
} from "./model.js";
/**
 * Inspects and verifies a signed guard transaction envelope against a pinned
 * deployment bundle, reconstructing the unsigned {@link Review} without
 * conflating distinct public identifiers:
 * - `txHash`: Stellar transaction hash (network-passphrase-bound payload hash, independent of signatures).
 * - `signedEnvelopeDigest`: SHA-256 hex digest of the signed `TransactionEnvelope` XDR (includes signatures).
 * - `signedXdr`: Signed `TransactionEnvelope` XDR string.
 * - `review.transactionXdr`: Unsigned `TransactionEnvelope` XDR string (`signatures: []`).
 * - `review.envelopeDigest`: SHA-256 hex digest of the unsigned `TransactionEnvelope` XDR.
 * - `review.intentHash`: SHA-256 hex digest of the canonical ScVal-encoded `ExitIntent`.
 * - `review.profileHash`: SHA-256 hex digest of the pinned `RouteProfile`.
 * - `review.observedAuthDigest`: SHA-256 hex digest of the Soroban authorization entries.
 * - `review.preparedLedger` / `review.preparedTime`: `"0"` / `0` when reconstructed from a signed envelope rather than live preparation.
 */
export function inspectSigned(
  signedXdr: string,
  b: DeploymentBundle,
  reviewId: string | null = null,
): SignedAttempt {
  const signed = decodeEnvelope(signedXdr, b.networkPassphrase);
  const op = signed.operations[0];
  if (
    op?.type !== "invokeHostFunction" ||
    op.func.type !== "hostFunctionTypeInvokeContract" ||
    op.func.invokeContract.args.length !== 1
  )
    throw new MierkhatError("UnsupportedEnvelope", "failure.authority");
  const intent = intentSchema.parse(
    decodeIntent(op.func.invokeContract.args[0]!, b),
  );
  const draft: ExitDraft = {
    environment: b.environment,
    epoch: b.epoch,
    revision: 1,
    intent,
  };
  verifyEnvelopePolicy(signed, draft, b);
  const unsigned = new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: txV1(signed), signatures: [] }),
    ),
    b.networkPassphrase,
  );
  const review: Review = {
    reviewId,
    draft,
    profile: b.profile,
    transactionXdr: unsigned.toXDR(),
    envelopeDigest: digest(unsigned.toEnvelope().toXDR()),
    intentHash: intentHash(intent),
    profileHash: b.profileHash,
    observedAuthDigest: authDigest(unsigned),
    preparedLedger: 0,
    preparedTime: "0",
    expectedReceiveRaw: intent.min_receive,
    feeMaximumStroops: unsigned.fee,
  };
  return verifySigned(signedXdr, review, b);
}
