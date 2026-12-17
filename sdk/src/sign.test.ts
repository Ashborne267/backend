import { describe, expect, it } from "vitest";
import {
  Address,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";
import { signExit, WalletDeclinedError } from "./sign.js";
import { sdkFixture } from "./test-fixture.js";
import { bundleProfileScVal } from "./codec.js";
import { MierkhatError } from "./amount.js";
import type { DeploymentBundle, WalletAdapter } from "./model.js";

function simulatedServer(b: DeploymentBundle, sequence: string): rpc.Server {
  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault,
    b.profile.router,
    b.profile.factory,
    ...b.profile.assets.flatMap((asset) => (asset.pair ? [asset.pair] : [])),
  ];
  return {
    getNetwork: async () => ({ passphrase: b.networkPassphrase }),
    getLatestLedger: async () => ({ sequence: 100, closeTime: "1000" }),
    getAccount: async () => ({ sequenceNumber: () => sequence }),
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
        retval = nativeToScVal(b.tokens.find((t) => t.address === address)!.symbol);
      else retval = nativeToScVal(7, { type: "u32" });
      return {
        id: "read",
        latestLedger: 100,
        minResourceFee: "1",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval },
      };
    },
  } as unknown as rpc.Server;
}

describe("signExit typed wallet-cancel outcome", () => {
  it("distinguishes declined prompts from invalid signatures and allows a later valid review", async () => {
    const f = sdkFixture();
    const server = simulatedServer(f.bundle, f.ledger.sourceSequence);
    const identity = async () => ({
      address: f.key.publicKey(),
      networkPassphrase: f.bundle.networkPassphrase,
    });

    // 1. Declined prompt -> typed cancelled outcome
    const declinedWallet: WalletAdapter = {
      identity,
      sign: async () => {
        throw new WalletDeclinedError("User declined prompt");
      },
    };
    await expect(signExit(f.review, f.bundle, declinedWallet, server)).resolves.toEqual({
      status: "cancelled",
      reason: "declined",
    });

    // 2. AbortSignal -> typed cancelled outcome with reason "aborted"
    const ac = new AbortController();
    ac.abort();
    await expect(signExit(f.review, f.bundle, declinedWallet, server, ac.signal)).resolves.toEqual({
      status: "cancelled",
      reason: "aborted",
    });

    // 3. Invalid signature -> throws MierkhatError("Signature"), NOT cancelled
    const wrongKey = Keypair.random();
    const invalidSigWallet: WalletAdapter = {
      identity,
      sign: async (xdr, passphrase) => {
        const tx = new Transaction(xdr, passphrase);
        tx.sign(wrongKey);
        return tx.toXDR();
      },
    };
    await expect(signExit(f.review, f.bundle, invalidSigWallet, server)).rejects.toMatchObject({
      code: "Signature",
    });
    await expect(
      signExit(f.review, f.bundle, invalidSigWallet, server),
    ).rejects.toBeInstanceOf(MierkhatError);

    // 4. Later valid signature on a fresh review still completes cleanly
    const fresh = sdkFixture();
    const freshServer = simulatedServer(fresh.bundle, fresh.ledger.sourceSequence);
    const validWallet: WalletAdapter = {
      identity: async () => ({
        address: fresh.key.publicKey(),
        networkPassphrase: fresh.bundle.networkPassphrase,
      }),
      sign: async (xdr, passphrase) => {
        const tx = new Transaction(xdr, passphrase);
        tx.sign(fresh.key);
        return tx.toXDR();
      },
    };
    const outcome = await signExit(fresh.review, fresh.bundle, validWallet, freshServer);
    expect(outcome.status).toBe("signed");
    if (outcome.status === "signed") {
      expect(outcome.attempt.txHash).toBeTruthy();
      expect(outcome.attempt.review.intentHash).toBe(fresh.review.intentHash);
    }
  });
});
