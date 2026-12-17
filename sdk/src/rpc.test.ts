import { expect, it, vi } from "vitest";
import {
  Address,
  SorobanDataBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  archivedObservation,
  decodeKnownReceipt,
  latestLedger,
  loadDeployment,
  type RpcDiagnostic,
} from "./rpc.js";
import { transactionObservation } from "./live.js";
import { sdkFixture } from "./test-fixture.js";
import { bundleProfileScVal, hex, intentHash, spec } from "./codec.js";
import testnetSetup from "../fixtures/testnet-setup.json" with { type: "json" };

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
