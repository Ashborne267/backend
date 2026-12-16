import { expect, it } from "vitest";
import {
  Account,
  Address,
  SorobanDataBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { decodeReceipt, loadDeployment, prepareExit } from "./rpc.js";
import { sdkFixture } from "./test-fixture.js";
import { bundleProfileScVal, hex, intentHash, spec, unhex } from "./codec.js";

it("verifies the destination share denomination before admitting a migration deployment", async () => {
  const f = sdkFixture(true);
  const b = f.bundle;
  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault, b.profile.router, b.profile.factory,
    ...b.profile.assets.flatMap((asset) => asset.pair ? [asset.pair] : []),
    b.migration!.destination,
  ];
  let destinationDecimals = b.migration!.destinationShareDecimals;
  let destinationReads = 0;
  const server = {
    getNetwork: async () => ({ passphrase: b.networkPassphrase }),
    getAccount: async () => ({ sequenceNumber: () => "1" }),
    getAccountEntry: async () => ({ signers: [], thresholds: { toBytes: () => new Uint8Array([1, 1, 1, 1]) } }),
    getLedgerEntries: async (...keys: { toXDR: (format: "base64") => string }[]) => ({
      entries: keys.map((key, n) => ({ key, val: {
        type: "contractData", contractData: { val: { type: "scvContractInstance", instance: {
          executable: n < pins.length
            ? { type: "contractExecutableWasm", wasmHash: pins[n]!.wasm_hash }
            : { type: "contractExecutableStellarAsset" },
        } } },
      } })),
    }),
    simulateTransaction: async (tx: { operations: unknown[] }) => {
      const op = tx.operations[0] as { func: { invokeContract: { contractAddress: Parameters<typeof Address.fromScAddress>[0]; functionName: string } } };
      const call = op.func.invokeContract;
      const address = Address.fromScAddress(call.contractAddress).toString();
      const method = call.functionName.toString();
      let retval;
      if (method === "profile") retval = bundleProfileScVal(b);
      else if (method === "symbol") retval = nativeToScVal(b.tokens.find(token => token.address === address)!.symbol);
      else {
        if (address === b.migration!.destination.address) destinationReads++;
        retval = nativeToScVal(address === b.migration!.destination.address ? destinationDecimals : 7, { type: "u32" });
      }
      return { id: "read", latestLedger: 100, minResourceFee: "1", transactionData: new SorobanDataBuilder(), result: { auth: [], retval } };
    },
  } as unknown as rpc.Server;
  expect(await loadDeployment(b, server, f.key.publicKey())).toEqual(b);
  destinationDecimals++;
  await expect(loadDeployment(b, server, f.key.publicKey())).rejects.toThrow("DestinationShareDecimals");
  expect(destinationReads).toBe(2);
});

function fixtureExitReceiptScVal(
  f: ReturnType<typeof sdkFixture>,
  ledger: number,
  timestamp: bigint,
) {
  return spec.nativeToScVal(
    {
      intent_id: unhex(f.draft.intent.intent_id),
      intent_hash: unhex(intentHash(f.draft.intent)),
      profile_hash: unhex(f.bundle.profileHash),
      owner: f.draft.intent.owner,
      shares_spent: BigInt(f.draft.intent.shares),
      received: 100n,
      withdrawn: [1n],
      swapped_out: [1n],
      ledger,
      timestamp,
    },
    xdr.ScSpecTypeDef.scSpecTypeUdt(
      new xdr.ScSpecTypeUdt({ name: new TextEncoder().encode("ExitReceipt") }),
    ),
  );
}

it("enforces the ledger boundary when RPC advances between quote and prepare (#91)", async () => {
  const f = sdkFixture();
  const op = f.tx.operations[0]!;
  if (op.type !== "invokeHostFunction") throw new Error("fixture");
  const childAuth = op.auth![0]!.rootInvocation.subInvocations[0]!;
  const retval = fixtureExitReceiptScVal(f, 100, 1000n);

  const makeAdvancingServer = (
    ledgers: Array<{ sequence: number; closeTime: string }>,
  ) => {
    let ledgerCalls = 0;
    return {
      getLatestLedger: async () =>
        ledgers[Math.min(ledgerCalls++, ledgers.length - 1)]!,
      getAccount: async () => new Account(f.key.publicKey(), "1"),
      simulateTransaction: async (tx: { operations: unknown[] }) => {
        const txOp = tx.operations[0] as {
          func: { invokeContract: xdr.InvokeContractArgs };
        };
        const auth = [
          new xdr.SorobanAuthorizationEntry({
            credentials:
              xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
            rootInvocation: new xdr.SorobanAuthorizedInvocation({
              function:
                xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
                  txOp.func.invokeContract,
                ),
              subInvocations: [childAuth],
            }),
          }),
        ];
        return {
          id: "sim",
          latestLedger: ledgers[0]!.sequence,
          minResourceFee: "900",
          transactionData: new SorobanDataBuilder().build().toXDR("base64"),
          results: [
            {
              auth: auth.map((a) => a.toXDR("base64")),
              xdr: retval.toXDR("base64"),
            },
          ],
          result: { auth, retval },
        };
      },
    } as unknown as rpc.Server;
  };

  // Advances within the 4-ledger / 20s freshness window: review carries the quote ledger (100).
  const acceptedReview = await prepareExit(
    f.draft,
    f.bundle,
    makeAdvancingServer([
      { sequence: 100, closeTime: "1000" },
      { sequence: 104, closeTime: "1020" },
    ]),
    true,
  );
  expect(acceptedReview.preparedLedger).toBe(100);
  expect(acceptedReview.preparedTime).toBe("1000");

  // Advances 1 ledger past the freshness window: rejected as StaleQuote.
  await expect(
    prepareExit(
      f.draft,
      f.bundle,
      makeAdvancingServer([
        { sequence: 100, closeTime: "1000" },
        { sequence: 105, closeTime: "1020" },
      ]),
      true,
    ),
  ).rejects.toThrow("StaleQuote");

  // Advances onto valid_before_ledger during preparation: rejected as Expired.
  const tightDraft = structuredClone(f.draft);
  tightDraft.intent.valid_before_ledger = 101;
  await expect(
    prepareExit(
      tightDraft,
      f.bundle,
      makeAdvancingServer([
        { sequence: 100, closeTime: "1000" },
        { sequence: 101, closeTime: "1005" },
      ]),
      true,
    ),
  ).rejects.toThrow("Expired");
});

it("observes confirmation before return metadata appears without manufacturing receipt fields (#92)", async () => {
  const f = sdkFixture();
  f.tx.sign(f.key);
  const hash = hex(f.tx.hash());
  const resultXdr = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("1000"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: xdr.TransactionResultExt.v0(),
  });
  let returnValue: xdr.ScVal | undefined;
  const server = {
    getTransaction: async (txHash: string) => {
      expect(txHash).toBe(hash);
      return {
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 101,
        envelopeXdr: f.tx.toEnvelope(),
        resultXdr,
        returnValue,
      };
    },
  } as unknown as rpc.Server;

  const withoutMetadata = await decodeReceipt(server, f.bundle, hash);
  expect(withoutMetadata.state).toBe("succeeded");
  expect(withoutMetadata.rawStatus).toBe("SUCCESS");
  expect(withoutMetadata.ledger).toBe(101);
  expect(withoutMetadata.actualFee).toBe("1000");
  expect(withoutMetadata.receipt).toBeUndefined();

  returnValue = fixtureExitReceiptScVal(f, 101, 1005n);
  const withMetadata = await decodeReceipt(server, f.bundle, hash);
  expect(withMetadata.state).toBe("succeeded");
  expect(withMetadata.ledger).toBe(101);
  expect(withMetadata.actualFee).toBe("1000");
  expect(withMetadata.receipt).toMatchObject({
    intentId: f.draft.intent.intent_id,
    intentHash: intentHash(f.draft.intent),
    profileHash: f.bundle.profileHash,
    owner: f.draft.intent.owner,
    sharesSpent: f.draft.intent.shares,
    received: "100",
    ledger: 101,
  });
});
