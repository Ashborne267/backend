import { afterEach, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Horizon,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  archivedObservation,
  decodeKnownReceipt,
  decodeReceipt,
  latestLedger,
  loadDeployment,
  prepareExit,
  type RpcDiagnostic,
} from "./rpc.js";
import { accountState, TESTNET_READER, transactionObservation } from "./live.js";
import { bundleSchema, type DeploymentBundle } from "./model.js";
import { sdkFixture } from "./test-fixture.js";
import { txV1, validateBundle } from "./policy.js";
import {
  bundleProfileScVal,
  hex,
  intentHash,
  intentScVal,
  migrationSpec,
  rootMethod,
  spec,
  unhex,
} from "./codec.js";
import testnetSetup from "../fixtures/testnet-setup.json" with { type: "json" };
import registry from "../deployments/index.json" with { type: "json" };

afterEach(() => vi.restoreAllMocks());

function mockDeploymentServer(
  b: ReturnType<typeof sdkFixture>["bundle"],
  options?: {
    onRead?: () => void;
    failAfter?: number;
    latestLedger?: number;
  },
) {
  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault,
    b.profile.router,
    b.profile.factory,
    ...b.profile.assets.flatMap((asset) => (asset.pair ? [asset.pair] : [])),
    ...(b.migration ? [b.migration.destination] : []),
  ];
  let reads = 0;
  return {
    getNetwork: async () => ({ passphrase: b.networkPassphrase }),
    getAccount: async () => ({ sequenceNumber: () => "1" }),
    getAccountEntry: async () => ({
      signers: [],
      thresholds: { toBytes: () => new Uint8Array([1, 1, 1, 1]) },
    }),
    getLedgerEntries: async (
      ...keys: { toXDR: (format: "base64") => string }[]
    ) => {
      reads++;
      options?.onRead?.();
      if (options?.failAfter && reads <= options.failAfter) {
        throw new Error("TransientRpcFailure");
      }
      return {
        latestLedger: options?.latestLedger ?? 100,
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
      };
    },
    simulateTransaction: async (tx: { operations: unknown[] }) => {
      const op = tx.operations[0] as {
        func: {
          invokeContract: {
            contractAddress: Parameters<typeof Address.fromScAddress>[0];
            functionName: string;
          };
        };
      };
      const call = op.func.invokeContract;
      const address = Address.fromScAddress(call.contractAddress).toString();
      const method = call.functionName.toString();
      let retval;
      if (method === "profile") retval = bundleProfileScVal(b);
      else if (method === "symbol")
        retval = nativeToScVal(
          b.tokens.find((token) => token.address === address)!.symbol,
        );
      else retval = nativeToScVal(7, { type: "u32" });
      return {
        id: "read",
        latestLedger: options?.latestLedger ?? 100,
        minResourceFee: "1",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval },
      };
    },
  } as unknown as rpc.Server;
}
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
it("normalizes network read duration and selected ledger in optional SDK diagnostics (#89)", async () => {
  const f = sdkFixture();
  const events: RpcDiagnostic[] = [];
  const server = mockDeploymentServer(f.bundle, { latestLedger: 4321 });
  (server as unknown as { getLatestLedger: () => Promise<unknown> }).getLatestLedger =
    async () => ({ sequence: 4321, closeTime: "1000" });

  await latestLedger(server, (event) => {
    events.push(event);
    throw new Error("Diagnostic listener failure must be isolated");
  });
  await loadDeployment(f.bundle, server, f.key.publicKey(), (event) => {
    events.push(event);
  });

  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(Number.isInteger(event.durationMs)).toBe(true);
    expect(event.durationMs).toBeGreaterThanOrEqual(0);
    expect(event.ledger).toBe(4321);
    expect(event.ok).toBe(true);
  }
  expect(events[0]?.operation).toBe("latestLedger");
  expect(events[1]?.operation).toBe("loadDeployment");
  expect(events[1]?.epoch).toBe(f.bundle.epoch);

  // Invalid/non-positive ledger values normalize to undefined rather than leaking bad numbers.
  const badServer = {
    getLatestLedger: async () => ({ sequence: -5, closeTime: "1000" }),
  } as unknown as rpc.Server;
  const normalized: RpcDiagnostic[] = [];
  await latestLedger(badServer, (event) => normalized.push(event));
  expect(normalized[0]?.ledger).toBeUndefined();
});

it("coalesces concurrent deployment verification reads for one epoch without reusing independent epochs or failed evaluations (#90)", async () => {
  const f = sdkFixture();
  let reads = 0;
  const server = mockDeploymentServer(f.bundle, {
    onRead: () => {
      reads++;
    },
    failAfter: 1,
  });

  // First call fails; a subsequent call must not reuse the failed evaluation.
  await expect(
    loadDeployment(f.bundle, server, f.key.publicKey()),
  ).rejects.toThrow("TransientRpcFailure");
  expect(reads).toBe(1);

  // Duplicate concurrent checks for the same epoch share a single promise and one read.
  const p1 = loadDeployment(f.bundle, server, f.key.publicKey());
  const p2 = loadDeployment(f.bundle, server, f.key.publicKey());
  expect(p1).toBe(p2);

  // Independent epoch does not share the promise and performs its own verification read.
  const otherEpoch = { ...f.bundle, epoch: "independent-epoch" };
  const p3 = loadDeployment(otherEpoch, server, f.key.publicKey());
  expect(p3).not.toBe(p1);

  await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
    f.bundle,
    f.bundle,
    otherEpoch,
  ]);
  expect(reads).toBe(3);
});

it("differentiates live return metadata, historical funding observation and confirmed-without-receipt without inventing amounts (#88)", async () => {
  const f = sdkFixture();
  f.tx.sign(f.key);
  const hash = hex(f.tx.hash());
  const resultXdr = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: xdr.TransactionResultExt.fromXDR(new Uint8Array(4)),
  });
  const receiptType = xdr.ScSpecTypeDef.scSpecTypeUdt(
    new xdr.ScSpecTypeUdt({ name: "ExitReceipt" }),
  );
  const receiptVal = spec.nativeToScVal(
    {
      intent_id: Buffer.from(f.draft.intent.intent_id, "hex"),
      intent_hash: Buffer.from(intentHash(f.draft.intent), "hex"),
      profile_hash: Buffer.from(f.bundle.profileHash, "hex"),
      owner: f.draft.intent.owner,
      shares_spent: BigInt(f.draft.intent.shares),
      received: 123n,
      withdrawn: [123n],
      swapped_out: [123n],
      ledger: 100,
      timestamp: 1000n,
    },
    receiptType,
  );

  // 1. Live return metadata: verified receipt from RPC returnValue.
  const liveServer = {
    getTransaction: async () => ({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 100,
      envelopeXdr: f.tx.toEnvelope(),
      resultXdr,
      returnValue: receiptVal,
    }),
  } as unknown as rpc.Server;
  const liveObs = await decodeKnownReceipt(liveServer, [f.bundle], hash);
  expect(liveObs.state).toBe("succeeded");
  expect(liveObs.provenance).toBe("live-return-metadata");
  expect(liveObs.receipt?.received).toBe("123");

  // 2. Confirmed-without-receipt: RPC SUCCESS without returnValue never invents amounts.
  const noReceiptServer = {
    getTransaction: async () => ({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 100,
      envelopeXdr: f.tx.toEnvelope(),
      resultXdr,
    }),
  } as unknown as rpc.Server;
  const noReceiptObs = await decodeKnownReceipt(
    noReceiptServer,
    [f.bundle],
    hash,
  );
  expect(noReceiptObs.state).toBe("succeeded");
  expect(noReceiptObs.provenance).toBe("confirmed-without-receipt");
  expect(noReceiptObs.receipt).toBeUndefined();

  // 3. Historical funding/setup observation via Horizon archive: no invented receipt.
  const setupFixture = testnetSetup[0]!;
  const setupEnvelope = xdr.TransactionEnvelope.fromXDR(
    setupFixture.signedXdr,
    "base64",
  );
  const oldTimestamp = new Date(Date.now() - 3600_000).toISOString();
  try {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            hash: setupFixture.hash,
            envelope_xdr: setupEnvelope.toXDR("base64"),
            result_xdr: resultXdr.toXDR("base64"),
            successful: true,
            ledger: 250,
            fee_charged: "100",
            created_at: oldTimestamp,
          }),
          { status: 200 },
        ),
    );
    const notFoundServer = {
      getTransaction: async () => ({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      }),
    } as unknown as rpc.Server;
    const fundingObs = await transactionObservation(
      notFoundServer,
      f.bundle,
      setupFixture.hash,
    );
    expect(fundingObs.state).toBe("succeeded");
    expect(fundingObs.provider).toBe("horizon-testnet.stellar.org");
    expect(fundingObs.provenance).toBe("historical-archive");
    expect(fundingObs.receipt).toBeUndefined();

    // Recent guarded exit on Horizon awaiting RPC return metadata -> pending + confirmed-without-receipt.
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            hash,
            envelope_xdr: f.tx.toEnvelope().toXDR("base64"),
            result_xdr: resultXdr.toXDR("base64"),
            successful: true,
            ledger: 100,
            fee_charged: "100",
            created_at: new Date().toISOString(),
          }),
          { status: 200 },
        ),
    );
    const awaitingObs = await archivedObservation(f.bundle, hash);
    expect(awaitingObs?.state).toBe("pending");
    expect(awaitingObs?.rawStatus).toBe("SUCCESS_AWAITING_RECEIPT");
    expect(awaitingObs?.provenance).toBe("confirmed-without-receipt");
    expect(awaitingObs?.receipt).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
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

it("loads a checked-in testnet bundle and queries read-only account state without wallet storage", async () => {
  const bundles = bundleSchema.array().parse(registry);
  const b: DeploymentBundle = validateBundle(
    bundles.find((entry) => entry.environment === "testnet" && entry.enabled && !entry.migration)!,
  );
  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault,
    b.profile.router,
    b.profile.factory,
    ...b.profile.assets.flatMap((asset) => (asset.pair ? [asset.pair] : [])),
  ];
  const server = {
    getNetwork: async () => ({ passphrase: b.networkPassphrase }),
    getLatestLedger: async () => ({ sequence: 123456, headerXdr: "" }),
    getAccount: async (id: string) => new Account(id, "1"),
    getAccountEntry: async () => ({
      signers: [],
      thresholds: { toBytes: () => new Uint8Array([1, 1, 1, 1]) },
    }),
    getLedgerEntries: async (...keys: { toXDR: (format: "base64") => string }[]) => ({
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
                    ? { type: "contractExecutableWasm", wasmHash: pins[n]!.wasm_hash }
                    : { type: "contractExecutableStellarAsset" },
              },
            },
          },
        },
      })),
    }),
    simulateTransaction: async (tx: { operations: unknown[] }) => {
      const op = tx.operations[0] as {
        func: { invokeContract: { contractAddress: Parameters<typeof Address.fromScAddress>[0]; functionName: string } };
      };
      const call = op.func.invokeContract;
      const address = Address.fromScAddress(call.contractAddress).toString();
      const method = call.functionName.toString();
      let retval;
      if (method === "profile") retval = bundleProfileScVal(b);
      else if (method === "symbol") retval = nativeToScVal(b.tokens.find((token) => token.address === address)!.symbol);
      else if (method === "decimals") retval = nativeToScVal(b.shareDecimals, { type: "u32" });
      else if (method === "balance") retval = nativeToScVal(0n, { type: "i128" });
      else throw new Error(`Unexpected method: ${method}`);
      return {
        id: "read",
        latestLedger: 123456,
        minResourceFee: "1",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval },
      };
    },
  } as unknown as rpc.Server;

  vi.spyOn(Horizon.Server.prototype, "loadAccount").mockResolvedValue({
    sequence: "1",
    balances: [{ asset_type: "native", balance: "100.0000000" }],
  } as never);

  const verified = await loadDeployment(b, server, TESTNET_READER);
  expect(verified.epoch).toBe(b.epoch);

  const state = await accountState(verified, server, TESTNET_READER);
  expect(state).toMatchObject({
    owner: TESTNET_READER,
    funded: true,
    nativeBalanceRaw: "1000000000",
    sharesRaw: "0",
    ledger: 123456,
  });
  expect(state.tokens).toHaveLength(b.tokens.length);
});
