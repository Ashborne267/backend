import { createHash } from "node:crypto";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { authDigest, verifyReview, verifySigned } from "./policy.js";
import {
  digest,
  intentHash,
  intentScVal,
  networkId,
  profileHash,
  bundleProfileHash,
  rootMethod,
} from "./codec.js";
import type { DeploymentBundle, ExitDraft, Review } from "./model.js";

export interface SyntheticLedgerState {
  sequence: number;
  timestamp: string;
  sourceSequence: string;
}

/** Deterministic clock and ledger helper that lets tests advance time, sequence, and sourceSequence independently. */
export class SyntheticClockLedger {
  private _sequence: number;
  private _timestamp: bigint;
  private _sourceSequence: bigint;

  constructor(
    initial?: Partial<{
      sequence: number;
      timestamp: string | number | bigint;
      sourceSequence: string | number | bigint;
    }>,
  ) {
    this._sequence = initial?.sequence ?? 100;
    this._timestamp = BigInt(initial?.timestamp ?? 1000);
    this._sourceSequence = BigInt(initial?.sourceSequence ?? 1);
  }

  /** Return the current ledger snapshot compatible with verifyReview and ExitController. */
  snapshot(): SyntheticLedgerState {
    return {
      sequence: this._sequence,
      timestamp: this._timestamp.toString(),
      sourceSequence: this._sourceSequence.toString(),
    };
  }

  /** Return the current timestamp as an ISO-8601 UTC string (interpreting timestamp as Unix seconds). */
  iso(): string {
    return new Date(Number(this._timestamp) * 1000).toISOString();
  }

  /** Advance only the ledger sequence by a non-negative integer delta. */
  advanceSequence(delta: number): SyntheticLedgerState {
    if (!Number.isInteger(delta) || delta < 0) {
      throw new RangeError("Sequence delta must be a non-negative integer");
    }
    this._sequence += delta;
    return this.snapshot();
  }

  /** Advance only the timestamp by a non-negative number of seconds. */
  advanceTime(deltaSeconds: number | bigint): SyntheticLedgerState {
    const d = BigInt(deltaSeconds);
    if (d < 0n) {
      throw new RangeError("Time delta must be non-negative");
    }
    this._timestamp += d;
    return this.snapshot();
  }

  /** Advance only the account source sequence by a non-negative delta. */
  advanceSourceSequence(delta: number | bigint = 1): SyntheticLedgerState {
    const d = BigInt(delta);
    if (d < 0n) {
      throw new RangeError("Source sequence delta must be non-negative");
    }
    this._sourceSequence += d;
    return this.snapshot();
  }
}

/** Derive a deterministic Ed25519 keypair from a label for reproducible test fixtures. */
export function deterministicKeypair(label = "fixture"): Keypair {
  const seed = createHash("sha256").update(`mierkhat:${label}`).digest();
  return Keypair.fromRawEd25519Seed(seed);
}

/** Create an isolated in-memory Storage-compatible store for deterministic recovery tests. */
export function memoryStorage() {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (n: number) => [...data.keys()][n] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
}

export interface SdkFixtureOptions {
  key?: Keypair;
  ledger?: Partial<SyntheticLedgerState>;
}

export function sdkFixture(migration = false, options?: SdkFixtureOptions) {
  const address = (n: number) =>
    StrKey.encodeContract(new Uint8Array(32).fill(n));
  const key = options?.key ?? Keypair.random();
  const clock = new SyntheticClockLedger(options?.ledger);
  const ledger = clock.snapshot();
  const validBeforeTime = (BigInt(ledger.timestamp) + 120n).toString();
  const validBeforeLedger = ledger.sequence + 24;
  const profile: DeploymentBundle["profile"] = {
    schema: 1,
    network_id: networkId(Networks.TESTNET),
    vault: { address: address(1), wasm_hash: "01".repeat(32) },
    router: { address: address(2), wasm_hash: "02".repeat(32) },
    factory: { address: address(3), wasm_hash: "03".repeat(32) },
    settlement: address(4),
    assets: [
      {
        asset: address(5),
        pair: { address: address(6), wasm_hash: "06".repeat(32) },
      },
    ],
    max_seconds: 300,
    max_ledgers: 64,
  };
  const bundle: DeploymentBundle = {
    environment: "testnet",
    epoch: "fixture",
    enabled: true,
    reviewed: true,
    networkPassphrase: Networks.TESTNET,
    guard: address(7),
    guardWasmHash: "07".repeat(32),
    profileHash: profileHash(profile),
    profile,
    tokens: [
      { address: address(4), symbol: "OUT", decimals: 7 },
      { address: address(5), symbol: "IN", decimals: 7 },
    ],
    vaultName: "Fixture",
    shareDecimals: 7,
    feeCeilingStroops: "1000000",
  };
  if (migration) {
    bundle.migration = {
      destination: { address: address(8), wasm_hash: "08".repeat(32) },
      destination_assets: [{ asset: profile.settlement, pair: null }],
      destinationName: "Destination",
      destinationShareDecimals: 7,
    };
    bundle.profileHash = bundleProfileHash(bundle);
  }
  const draft: ExitDraft = {
    environment: "testnet",
    epoch: "fixture",
    revision: 1,
    intent: {
      schema: 1,
      network_id: profile.network_id,
      guard: bundle.guard,
      profile_hash: bundle.profileHash,
      intent_id: "08".repeat(32),
      owner: key.publicKey(),
      recipient: key.publicKey(),
      shares: "9007199254740993",
      ...(migration
        ? {
            migration: {
              convert_inputs: ["0"],
              min_deposit: ["1"],
              min_destination_shares: "1",
            },
          }
        : {}),
      min_withdraw: ["1"],
      min_swap: ["1"],
      min_receive: "1",
      valid_before_time: validBeforeTime,
      valid_before_ledger: validBeforeLedger,
    },
  };
  const raw = new Contract(bundle.guard).call(
    rootMethod(bundle),
    intentScVal(draft.intent),
  );
  if (
    raw.body.type !== "invokeHostFunction" ||
    raw.body.invokeHostFunctionOp.hostFunction.type !==
      "hostFunctionTypeInvokeContract"
  )
    throw Error("fixture");
  const root = raw.body.invokeHostFunctionOp.hostFunction.invokeContract;
  const child = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(profile.vault.address).toScAddress(),
    functionName: "transfer",
    args: [
      Address.fromString(key.publicKey()).toScVal(),
      Address.fromString(bundle.guard).toScVal(),
      nativeToScVal(BigInt(draft.intent.shares), { type: "i128" }),
    ],
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function:
        xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          root,
        ),
      subInvocations: [
        new xdr.SorobanAuthorizedInvocation({
          function:
            xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              child,
            ),
          subInvocations: [],
        }),
      ],
    }),
  });
  const tx = new TransactionBuilder(
    new Account(key.publicKey(), ledger.sourceSequence),
    {
      networkPassphrase: Networks.TESTNET,
      fee: "1000",
    },
  )
    .addOperation(
      Operation.invokeHostFunction({
        func: raw.body.invokeHostFunctionOp.hostFunction,
        auth: [auth],
      }),
    )
    .setTimebounds(0, Number(validBeforeTime) - 1)
    .setLedgerbounds(0, validBeforeLedger)
    .setSorobanData(new SorobanDataBuilder().build())
    .build();
  const review: Review = {
    reviewId: null,
    draft,
    profile,
    transactionXdr: tx.toXDR(),
    envelopeDigest: digest(tx.toEnvelope().toXDR()),
    intentHash: intentHash(draft.intent),
    profileHash: bundle.profileHash,
    observedAuthDigest: authDigest(tx),
    preparedLedger: ledger.sequence,
    preparedTime: ledger.timestamp,
    expectedReceiveRaw: "100",
    feeMaximumStroops: tx.fee,
  };
  return {
    bundle,
    draft,
    review,
    key,
    tx,
    ledger,
    clock,
  };
}
