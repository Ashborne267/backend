import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { bundleSchema, networkId, profileHash } from "@mierkhat/sdk";
import { createApp } from "./app.js";
import { registerScheduledJobs } from "./jobs.js";
import type { Providers } from "./providers.js";
import type { Store } from "./store.js";

function createMemoryRequest(method: string, url: string) {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {
      this.push(null);
    },
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  Object.assign(socket, {
    remoteAddress: "127.0.0.1",
    destroyed: false,
    cork() {},
    uncork() {},
  });

  const request = new IncomingMessage(socket as unknown as Socket);
  request.method = method;
  request.url = url;
  request.headers = { host: "smoke.local" };

  const response = new ServerResponse(request);
  response.assignSocket(socket as unknown as Socket);

  const parseResponse = () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const splitAt = raw.indexOf("\r\n\r\n");
    const headText = splitAt >= 0 ? raw.slice(0, splitAt) : "";
    const bodyText = splitAt >= 0 ? raw.slice(splitAt + 4) : raw;
    const headers: Record<string, string> = {};
    for (const line of headText.split("\r\n").slice(1)) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[line.slice(0, colon).toLowerCase()] = line
          .slice(colon + 1)
          .trim();
      }
    }
    return {
      statusCode: response.statusCode,
      headers,
      bodyText,
      json: () => JSON.parse(bodyText),
    };
  };

  return { request, response, parseResponse };
}

function smokeBundle() {
  const contract = (n: number) =>
    StrKey.encodeContract(new Uint8Array(32).fill(n));
  const profile = {
    schema: 1 as const,
    network_id: networkId(Networks.TESTNET),
    vault: { address: contract(1), wasm_hash: "01".repeat(32) },
    router: { address: contract(2), wasm_hash: "02".repeat(32) },
    factory: { address: contract(3), wasm_hash: "03".repeat(32) },
    settlement: contract(4),
    assets: [
      {
        asset: contract(5),
        pair: { address: contract(6), wasm_hash: "06".repeat(32) },
      },
    ],
    max_seconds: 300 as const,
    max_ledgers: 64 as const,
  };
  return bundleSchema.parse({
    environment: "testnet",
    epoch: "smoke-fixture",
    enabled: true,
    reviewed: true,
    networkPassphrase: Networks.TESTNET,
    guard: contract(7),
    guardWasmHash: "07".repeat(32),
    profileHash: profileHash(profile),
    profile,
    tokens: [
      { address: contract(4), symbol: "OUT", decimals: 7 },
      { address: contract(5), symbol: "IN", decimals: 7 },
    ],
    vaultName: "SmokeFixture",
    shareDecimals: 7,
    feeCeilingStroops: "1000000",
  });
}

describe("hosted entry-point smoke test without network dependencies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("produces route responses through api/index.js using injected configuration without opening a local listener", async () => {
    const bundle = smokeBundle();
    const owner = Keypair.random().publicKey();
    const txHash = "a".repeat(64);
    const observation = {
      hash: txHash,
      state: "succeeded" as const,
      ledger: 123,
      observedAt: "2026-01-01T00:00:00.000Z",
    };

    const store = {
      pool: {
        query: vi.fn(async () => ({ rows: [{ "?column?": 1 }], rowCount: 1 })),
      },
      getAttempt: vi.fn(async () => ({
        environment: "testnet",
        tx_hash: txHash,
        epoch: bundle.epoch,
        owner,
        intent_id: "08".repeat(32),
        intent_hash: "09".repeat(32),
        signed_envelope_digest: "0a".repeat(32),
        state: "succeeded",
        version: "1",
        observation,
      })),
    } as unknown as Store;

    const providers = {} as Providers;
    const app = await createApp({
      store,
      providers,
      bundles: [bundle],
      origins: [],
      trustProxy: true,
    });
    const jobs = {
      runOnce: vi.fn(async () => {}),
      runWindow: vi.fn(async () => {}),
      settle: vi.fn(async () => {}),
    };
    registerScheduledJobs(app, undefined, async () => {
      await jobs.runWindow();
    });

    const attachDatabasePool = vi.fn();
    const waitUntil = vi.fn();
    const pool = {};

    vi.doMock("@vercel/functions", () => ({
      attachDatabasePool,
      waitUntil,
    }));
    vi.doMock("../dist/server.js", () => ({
      app,
      jobs,
      pool,
    }));

    try {
      const { default: handler } = (await import(
        // @ts-expect-error api/index.js is a plain JS entry point without .d.ts
        "../api/index.js"
      )) as {
        default: (
          request: IncomingMessage,
          response: ServerResponse,
        ) => Promise<void>;
      };

      expect(attachDatabasePool).toHaveBeenCalledWith(pool);
      expect(app.server.listening).toBe(false);

      const health = createMemoryRequest("GET", "/v1/health");
      await handler(health.request, health.response);
      const healthResult = health.parseResponse();
      expect(healthResult.statusCode).toBe(200);
      expect(healthResult.json()).toEqual({
        status: "ready",
        enabledDeployments: 1,
      });
      expect(healthResult.headers["cache-control"]).toBe("no-store");
      expect(healthResult.headers["x-content-type-options"]).toBe("nosniff");
      expect(waitUntil).not.toHaveBeenCalled();

      const missing = createMemoryRequest("GET", "/v1/missing");
      await handler(missing.request, missing.response);
      expect(missing.parseResponse().statusCode).toBe(404);

      const internal = createMemoryRequest("GET", "/v1/internal/run");
      await handler(internal.request, internal.response);
      expect(internal.parseResponse().statusCode).toBe(401);

      const tx = createMemoryRequest(
        "GET",
        `/v1/transactions/${txHash}?environment=testnet`,
      );
      await handler(tx.request, tx.response);
      const txResult = tx.parseResponse();
      expect(txResult.statusCode).toBe(200);
      expect(txResult.json()).toEqual(observation);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(jobs.runWindow).toHaveBeenCalledTimes(1);
      expect(app.server.listening).toBe(false);
    } finally {
      await jobs.settle();
      await app.close();
    }
  });
});
