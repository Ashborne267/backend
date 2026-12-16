import { expect, it } from "vitest";
import {
  Account,
  Address,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { decodeKnownReceipt, loadDeployment } from "./rpc.js";
import { sdkFixture } from "./test-fixture.js";
import { txV1 } from "./policy.js";
import { bundleProfileScVal, hex, intentHash, intentScVal, migrationSpec, rootMethod } from "./codec.js";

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

it("selects the trusted route by guard invocation regardless of registry order and never manufactures missing receipts", async () => {
  const exitRoute = sdkFixture(false);
  const migrationRoute = sdkFixture(true);
  const altGuard = StrKey.encodeContract(new Uint8Array(32).fill(17));
  const migrationBundle = { ...migrationRoute.bundle, guard: altGuard };
  const migrationIntent = { ...migrationRoute.draft.intent, guard: altGuard };

  const rootArgs = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(altGuard).toScAddress(),
    functionName: rootMethod(migrationBundle),
    args: [intentScVal(migrationIntent)],
  });
  const childArgs = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(migrationBundle.profile.vault.address).toScAddress(),
    functionName: "transfer",
    args: [
      Address.fromString(migrationRoute.key.publicKey()).toScVal(),
      Address.fromString(altGuard).toScVal(),
      nativeToScVal(BigInt(migrationIntent.shares), { type: "i128" }),
    ],
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(rootArgs),
      subInvocations: [
        new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(childArgs),
          subInvocations: [],
        }),
      ],
    }),
  });
  const tx = new TransactionBuilder(new Account(migrationRoute.key.publicKey(), "1"), {
    fee: "1000",
    networkPassphrase: migrationBundle.networkPassphrase,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(rootArgs),
        auth: [auth],
      }),
    )
    .setTimebounds(0, 1119)
    .setLedgerbounds(0, 124)
    .setSorobanData(
      (txV1(migrationRoute.tx).ext as { sorobanData: xdr.SorobanTransactionData }).sorobanData,
    )
    .build();
  tx.sign(migrationRoute.key);

  const hash = hex(tx.hash());
  const ledger = 123;
  const resultXdr = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("950"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: xdr.TransactionResultExt.v0(),
  });
  const returnValue = migrationSpec.nativeToScVal({
    destination: migrationBundle.migration!.destination.address,
    destination_shares: BigInt(migrationIntent.migration!.min_destination_shares),
    deposited: [1n],
    converted: [0n],
    refund_assets: [],
    refunds: [],
    intent_id: Buffer.from(migrationIntent.intent_id, "hex"),
    intent_hash: Buffer.from(intentHash(migrationIntent), "hex"),
    profile_hash: Buffer.from(migrationBundle.profileHash, "hex"),
    owner: migrationIntent.owner,
    shares_spent: BigInt(migrationIntent.shares),
    received: BigInt(migrationIntent.min_receive),
    withdrawn: [1n],
    swapped_out: [1n],
    ledger,
    timestamp: 1100n,
  }, xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: new TextEncoder().encode("MigrationReceipt") })));

  let includeReturnValue = true;
  const server = {
    getTransaction: async () => ({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger,
      envelopeXdr: tx.toEnvelope(),
      resultXdr,
      ...(includeReturnValue ? { returnValue } : {}),
    }),
  } as unknown as rpc.Server;

  // Order 1: [exitRoute.bundle, migrationBundle] -> still selects migrationBundle from tx
  const firstOrder = await decodeKnownReceipt(
    server,
    [exitRoute.bundle, migrationBundle],
    hash,
  );
  expect(firstOrder.state).toBe("succeeded");
  expect(firstOrder.receipt?.profileHash).toBe(migrationBundle.profileHash);
  expect(firstOrder.receipt?.migration?.destination).toBe(
    migrationBundle.migration!.destination.address,
  );

  // Order 2: [migrationBundle, exitRoute.bundle] -> identical decoded receipt
  const secondOrder = await decodeKnownReceipt(
    server,
    [migrationBundle, exitRoute.bundle],
    hash,
  );
  expect(secondOrder.receipt).toEqual(firstOrder.receipt);

  // Absent return metadata -> never manufactures a receipt
  includeReturnValue = false;
  const withoutMetadata = await decodeKnownReceipt(
    server,
    [exitRoute.bundle, migrationBundle],
    hash,
  );
  expect(withoutMetadata.state).toBe("succeeded");
  expect(withoutMetadata.ledger).toBe(ledger);
  expect(withoutMetadata.actualFee).toBe("950");
  expect(withoutMetadata.receipt).toBeUndefined();
});
