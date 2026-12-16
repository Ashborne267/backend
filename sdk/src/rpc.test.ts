import { afterEach, expect, it, vi } from "vitest";
import { Account, Address, Horizon, SorobanDataBuilder, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { loadDeployment } from "./rpc.js";
import { accountState, TESTNET_READER } from "./live.js";
import { bundleSchema, type DeploymentBundle } from "./model.js";
import { validateBundle } from "./policy.js";
import { sdkFixture } from "./test-fixture.js";
import { bundleProfileScVal } from "./codec.js";
import registry from "../deployments/index.json" with { type: "json" };

afterEach(() => vi.restoreAllMocks());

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
