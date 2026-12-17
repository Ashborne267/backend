import { afterEach, describe, it, expect, vi } from "vitest";
import {
  Address,
  Asset,
  Contract,
  Horizon,
  Networks,
  SorobanDataBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { sdkFixture } from "./test-fixture.js";
import {
  validateBundle,
  validateIntent,
  verifyEnvelopePolicy,
  verifyReview,
  verifySigned,
} from "./policy.js";
import {
  decodeIntent,
  intentHash,
  intentScVal,
  bundleProfileHash,
  bundleProfileScVal,
  profileHash,
  rootMethod,
} from "./codec.js";
import { inspectSigned } from "./submission.js";
import {
  migrationCompositionPreview,
  minimumAfterMovement,
  planWithdrawal,
  previewMigration,
  quoteMigration,
} from "./planning.js";
import { TESTNET_ISSUER } from "./live.js";
import type { DeploymentBundle, ExitIntent } from "./model.js";

afterEach(() => vi.restoreAllMocks());

function planningHarness(options: {
  migration?: boolean;
  sharesRaw: string;
  initialLedger: number;
  initialTime: string;
  receiveForShares: (shares: bigint) => bigint;
  migrationResult?: (intent: ExitIntent) => {
    destinationShares: bigint;
    deposited: bigint[];
    converted: bigint[];
    refundAssets: string[];
    refunds: bigint[];
  };
}) {
  const f = sdkFixture(!!options.migration);
  const b: DeploymentBundle = structuredClone(f.bundle);
  const outAsset = new Asset("OUT", TESTNET_ISSUER);
  const inAsset = new Asset("IN", TESTNET_ISSUER);
  const outId = outAsset.contractId(Networks.TESTNET);
  const inId = inAsset.contractId(Networks.TESTNET);
  b.profile.settlement = outId;
  b.profile.assets = [
    {
      asset: inId,
      pair: b.profile.assets[0]!.pair,
    },
  ];
  b.tokens = [
    { address: outId, symbol: "OUT", decimals: 7 },
    { address: inId, symbol: "IN", decimals: 7 },
  ];
  if (b.migration) {
    b.migration.destination_assets = [
      { asset: inId, pair: b.profile.assets[0]!.pair },
      { asset: outId, pair: null },
    ];
    b.profileHash = bundleProfileHash(b);
  } else {
    b.profileHash = profileHash(b.profile);
  }

  let ledger = options.initialLedger;
  let closeTime = options.initialTime;
  const owner = f.key.publicKey();

  vi.spyOn(Horizon.Server.prototype, "loadAccount").mockResolvedValue({
    sequence: "1",
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      { asset_code: "OUT", asset_issuer: TESTNET_ISSUER, balance: "10.0000000" },
      { asset_code: "IN", asset_issuer: TESTNET_ISSUER, balance: "10.0000000" },
    ],
  } as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>);

  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault,
    b.profile.router,
    b.profile.factory,
    ...b.profile.assets.flatMap((asset) => (asset.pair ? [asset.pair] : [])),
    ...(b.migration ? [b.migration.destination] : []),
  ];

  const scMap = (entries: [string, xdr.ScVal][]) =>
    xdr.ScVal.scvMap(
      entries
        .sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))
        .map(
          ([k, val]) =>
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol(k),
              val,
            }),
        ),
    );

  const server = {
    getNetwork: async () => ({ passphrase: b.networkPassphrase }),
    getLatestLedger: async () => ({ sequence: ledger, closeTime }),
    getAccount: async () => ({
      accountId: () => owner,
      sequenceNumber: () => "1",
      incrementSequenceNumber: () => {},
    }),
    getAccountEntry: async () => ({
      signers: [],
      thresholds: { toBytes: () => new Uint8Array([1, 1, 1, 1]) },
    }),
    getLedgerEntries: async (
      ...keys: { toXDR: (format: "base64") => string }[]
    ) => ({
      entries: keys.map((key, n) => ({
        key,
        val: {
          type: "contractData",
          contractData: {
            val: {
              type: "scvContractInstance",
              instance: {
                executable:
                  n < pins.length
                    ? {
                        type: "contractExecutableWasm",
                        wasmHash: pins[n]!.wasm_hash,
                      }
                    : { type: "contractExecutableStellarAsset" },
              },
            },
          },
        },
      })),
    }),
    simulateTransaction: async (tx: { operations: unknown[] }) => {
      const op = tx.operations[0] as {
        func: {
          invokeContract: {
            contractAddress: Parameters<typeof Address.fromScAddress>[0];
            functionName: string;
            args: xdr.ScVal[];
          };
        };
      };
      const call = op.func.invokeContract;
      const address = Address.fromScAddress(call.contractAddress).toString();
      const method = call.functionName.toString();

      if (method === "profile") {
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: { auth: [], retval: bundleProfileScVal(b) },
        };
      }
      if (method === "symbol") {
        const sym = b.tokens.find((t) => t.address === address)!.symbol;
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: { auth: [], retval: nativeToScVal(sym) },
        };
      }
      if (method === "decimals") {
        const dec =
          b.migration && address === b.migration.destination.address
            ? b.migration.destinationShareDecimals
            : 7;
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: { auth: [], retval: nativeToScVal(dec, { type: "u32" }) },
        };
      }
      if (method === "balance") {
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: {
            auth: [],
            retval: nativeToScVal(BigInt(options.sharesRaw), { type: "i128" }),
          },
        };
      }
      if (method === "get_asset_amounts_per_shares") {
        const fullShares = scValToNative(call.args[0]!) as bigint;
        const amount = options.receiveForShares(fullShares);
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: {
            auth: [],
            retval: xdr.ScVal.scvVec([
              nativeToScVal(amount, { type: "i128" }),
            ]),
          },
        };
      }
      if (method === "router_get_amounts_out") {
        const amtIn = scValToNative(call.args[0]!) as bigint;
        return {
          id: "read",
          latestLedger: ledger,
          minResourceFee: "1",
          transactionData: new SorobanDataBuilder(),
          result: {
            auth: [],
            retval: xdr.ScVal.scvVec([
              nativeToScVal(amtIn, { type: "i128" }),
              nativeToScVal(amtIn, { type: "i128" }),
            ]),
          },
        };
      }
      if (method === rootMethod(b)) {
        const intent = decodeIntent(call.args[0]!, b);
        const received = options.receiveForShares(BigInt(intent.shares));
        const root = new Contract(b.guard).call(method, call.args[0]!);
        if (
          root.body.type !== "invokeHostFunction" ||
          root.body.invokeHostFunctionOp.hostFunction.type !==
            "hostFunctionTypeInvokeContract"
        )
          throw Error("fixture");
        const child = new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(
            b.profile.vault.address,
          ).toScAddress(),
          functionName: "transfer",
          args: [
            Address.fromString(owner).toScVal(),
            Address.fromString(b.guard).toScVal(),
            nativeToScVal(BigInt(intent.shares), { type: "i128" }),
          ],
        });
        const auth = new xdr.SorobanAuthorizationEntry({
          credentials:
            xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function:
              xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
                root.body.invokeHostFunctionOp.hostFunction.invokeContract,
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
        const commonFields: [string, xdr.ScVal][] = [
          ["intent_id", nativeToScVal(Buffer.from(intent.intent_id, "hex"))],
          ["intent_hash", nativeToScVal(Buffer.from(intentHash(intent), "hex"))],
          ["profile_hash", nativeToScVal(Buffer.from(b.profileHash, "hex"))],
          ["owner", Address.fromString(owner).toScVal()],
          ["shares_spent", nativeToScVal(BigInt(intent.shares), { type: "i128" })],
          ["received", nativeToScVal(received, { type: "i128" })],
          [
            "withdrawn",
            xdr.ScVal.scvVec([nativeToScVal(received, { type: "i128" })]),
          ],
          [
            "swapped_out",
            xdr.ScVal.scvVec([nativeToScVal(received, { type: "i128" })]),
          ],
          ["ledger", nativeToScVal(ledger, { type: "u32" })],
          ["timestamp", nativeToScVal(BigInt(closeTime), { type: "u64" })],
        ];
        if (b.migration && options.migrationResult) {
          const m = options.migrationResult(intent);
          commonFields.push(
            ["destination", Address.fromString(b.migration.destination.address).toScVal()],
            ["destination_shares", nativeToScVal(m.destinationShares, { type: "i128" })],
            [
              "deposited",
              xdr.ScVal.scvVec(
                m.deposited.map((v) => nativeToScVal(v, { type: "i128" })),
              ),
            ],
            [
              "converted",
              xdr.ScVal.scvVec(
                m.converted.map((v) => nativeToScVal(v, { type: "i128" })),
              ),
            ],
            [
              "refund_assets",
              xdr.ScVal.scvVec(
                m.refundAssets.map((a) => Address.fromString(a).toScVal()),
              ),
            ],
            [
              "refunds",
              xdr.ScVal.scvVec(
                m.refunds.map((v) => nativeToScVal(v, { type: "i128" })),
              ),
            ],
          );
        }
        return {
          id: "sim",
          _parsed: true,
          latestLedger: ledger,
          minResourceFee: "100",
          transactionData: new SorobanDataBuilder(),
          result: { auth: [auth], retval: scMap(commonFields) },
        };
      }
      throw new Error(`Unexpected contract method: ${method}`);
    },
  } as unknown as rpc.Server;

  return {
    bundle: b,
    owner,
    server,
    setLedger(nextLedger: number, nextTime: string) {
      ledger = nextLedger;
      closeTime = nextTime;
    },
  };
}
describe("migration domain and outcome binding", () => {
  it("roundtrips both domains and admits only the exact reviewed root and source share transfer", () => {
    for (const migration of [false, true]) {
      const f = sdkFixture(migration);
      validateBundle(f.bundle);
      verifyEnvelopePolicy(f.tx, f.draft, f.bundle);
      verifyReview(f.review, f.draft, f.bundle, f.ledger);
      expect(decodeIntent(intentScVal(f.draft.intent), f.bundle)).toEqual(
        f.draft.intent,
      );
      f.tx.sign(f.key);
      const signed = verifySigned(f.tx.toXDR(), f.review, f.bundle);
      expect(inspectSigned(signed.signedXdr, f.bundle).txHash).toBe(
        signed.txHash,
      );
    }
  });
  it("rejects a changed destination, missing bounds, excessive conversion budget and altered share floor", () => {
    const f = sdkFixture(true);
    const changed = structuredClone(f.bundle);
    changed.migration!.destination.address = f.bundle.profile.vault.address;
    changed.profileHash = bundleProfileHash(changed);
    expect(() => validateBundle(changed)).toThrow();
    const missing = structuredClone(f.draft);
    delete missing.intent.migration;
    expect(() => validateIntent(missing, f.bundle)).toThrow();
    const budget = structuredClone(f.draft);
    budget.intent.migration!.convert_inputs = ["2"];
    expect(() => validateIntent(budget, f.bundle)).toThrow();
    const floor = structuredClone(f.draft);
    floor.intent.migration!.min_destination_shares = "2";
    expect(intentHash(floor.intent)).not.toBe(intentHash(f.draft.intent));
    expect(() => verifyEnvelopePolicy(f.tx, floor, f.bundle)).toThrow();
    expect(() =>
      verifyEnvelopePolicy(sdkFixture().tx, f.draft, f.bundle),
    ).toThrow();
  });
  it("keeps integer precision and rejects unsupported movement bounds", () => {
    expect(minimumAfterMovement("900719925474099300", 50)).toBe(
      "896216325846728803",
    );
    expect(minimumAfterMovement("1", 50)).toBe("1");
    for (const value of [0, 501, 1.1, NaN])
      expect(() => minimumAfterMovement("100", value)).toThrow();
  });
});

describe("deterministic withdrawal planning and migration preview", () => {
  it("marks withdrawal plans with the estimator read ledger so identical amounts at different ledgers are distinguishable", async () => {
    const h = planningHarness({
      sharesRaw: "9007199254740993",
      initialLedger: 100,
      initialTime: "1000",
      receiveForShares: (shares) => shares,
    });
    const targetRaw = "1000000000000000";
    const planA = await planWithdrawal(h.bundle, h.server, h.owner, targetRaw);
    h.setLedger(105, "1025");
    const planB = await planWithdrawal(h.bundle, h.server, h.owner, targetRaw);

    expect(planA.observedLedger).toBe(100);
    expect(planA.observedAt).toBe("1000");
    expect(planB.observedLedger).toBe(105);
    expect(planB.observedAt).toBe("1025");
    expect(planA.observedLedger).not.toBe(planB.observedLedger);
    expect(planA.targetRaw).toBe(targetRaw);
    expect(planB.targetRaw).toBe(targetRaw);
    expect(planA.review.reviewId).toBeNull();
    expect("signedXdr" in planA).toBe(false);
    expect("txHash" in planA).toBe(false);
  });

  it("compares target estimates one unit below, exactly at, and one unit above the feasible boundary", async () => {
    const sharesRaw = "9007199254740993";
    const h = planningHarness({
      sharesRaw,
      initialLedger: 200,
      initialTime: "2000",
      receiveForShares: (shares) => shares,
    });
    const boundary = BigInt(minimumAfterMovement(sharesRaw, 50));
    const below = (boundary - 1n).toString();
    const exact = boundary.toString();
    const above = (boundary + 1n).toString();

    const belowPlan = await planWithdrawal(h.bundle, h.server, h.owner, below, 50);
    expect(belowPlan.targetRaw).toBe(below);
    expect(belowPlan.draft.intent.min_receive).toBe(below);
    expect(belowPlan.review.reviewId).toBeNull();
    expect("signedXdr" in belowPlan).toBe(false);

    const exactPlan = await planWithdrawal(h.bundle, h.server, h.owner, exact, 50);
    expect(exactPlan.targetRaw).toBe(exact);
    expect(exactPlan.draft.intent.min_receive).toBe(exact);
    expect(exactPlan.review.reviewId).toBeNull();
    expect("signedXdr" in exactPlan).toBe(false);

    await expect(
      planWithdrawal(h.bundle, h.server, h.owner, above, 50),
    ).rejects.toThrow("TargetUnavailable");
  });

  it("exposes a read-only migration composition preview with separate intermediary input, deposit, and refund quantities", async () => {
    const sharesRaw = "9007199254740994";
    const h = planningHarness({
      migration: true,
      sharesRaw,
      initialLedger: 300,
      initialTime: "3000",
      receiveForShares: (shares) => shares,
      migrationResult: (intent) => {
        const input0 = BigInt(intent.migration!.convert_inputs[0]!);
        return {
          destinationShares: 9007199254740995n,
          deposited: [input0 - 10n, 4481081629233640n],
          converted: [input0 - 5n, 0n],
          refundAssets: [
            h.bundle.migration!.destination_assets[0]!.asset,
            h.bundle.profile.settlement,
          ],
          refunds: [5n, 123n],
        };
      },
    });

    const quote = await quoteMigration(h.bundle, h.server, h.owner, sharesRaw, 50);
    const previewFromQuote = migrationCompositionPreview(h.bundle, quote);
    const preview = await previewMigration(h.bundle, h.server, h.owner, sharesRaw, 50);

    expect(preview).toEqual(previewFromQuote);
    expect(preview.readOnly).toBe(true);
    expect(preview.sharesRaw).toBe(sharesRaw);
    expect(preview.destinationSharesRaw).toBe("9007199254740995");
    expect(preview.observedLedger).toBe(300);
    expect(preview.observedAt).toBe("3000");

    const expectedBudget0 = quote.draft.intent.migration!.convert_inputs[0]!;
    expect(preview.intermediaryInputs).toEqual([
      {
        asset: h.bundle.migration!.destination_assets[0]!.asset,
        budgetInputRaw: expectedBudget0,
        convertedRaw: (BigInt(expectedBudget0) - 5n).toString(),
      },
      {
        asset: h.bundle.profile.settlement,
        budgetInputRaw: "0",
        convertedRaw: "0",
      },
    ]);
    expect(preview.destinationDeposits).toEqual([
      {
        asset: h.bundle.migration!.destination_assets[0]!.asset,
        depositedRaw: (BigInt(expectedBudget0) - 10n).toString(),
      },
      {
        asset: h.bundle.profile.settlement,
        depositedRaw: "4481081629233640",
      },
    ]);
    expect(preview.estimatedRefunds).toEqual([
      {
        asset: h.bundle.migration!.destination_assets[0]!.asset,
        refundRaw: "5",
      },
      {
        asset: h.bundle.profile.settlement,
        refundRaw: "123",
      },
    ]);

    for (const forbidden of [
      "transactionXdr",
      "signedXdr",
      "txHash",
      "signedEnvelopeDigest",
      "envelopeDigest",
      "reviewId",
      "draft",
      "review",
    ]) {
      expect(forbidden in preview).toBe(false);
    }
  });
});
