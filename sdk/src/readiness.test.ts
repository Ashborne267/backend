import { describe, it, expect, vi, beforeEach } from "vitest";
import type { rpc } from "@stellar/stellar-sdk";
import { MierkhatError } from "./amount.js";
import { sdkFixture } from "./test-fixture.js";

const mocks = vi.hoisted(() => ({
  accountState: vi.fn(),
  quoteExit: vi.fn(),
  latestLedger: vi.fn(),
  loadDeployment: vi.fn(),
  prepareExit: vi.fn(),
}));

vi.mock("./live.js", async () => {
  const actual = await vi.importActual<typeof import("./live.js")>("./live.js");
  return {
    ...actual,
    accountState: mocks.accountState,
    quoteExit: mocks.quoteExit,
  };
});

vi.mock("./rpc.js", async () => {
  const actual = await vi.importActual<typeof import("./rpc.js")>("./rpc.js");
  return {
    ...actual,
    latestLedger: mocks.latestLedger,
    loadDeployment: mocks.loadDeployment,
    prepareExit: mocks.prepareExit,
  };
});

import { withdrawalReadiness } from "./planning.js";

describe("withdrawalReadiness independent cancellation", () => {
  const server = {} as rpc.Server;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("cancels obsolete reads without canceling newer requests and preserves exact raw amounts", async () => {
    const f = sdkFixture();
    const owner = f.key.publicKey();
    const sharesRaw = "900719925474099300";
    const receiveRaw = "900719925474099501";

    let releaseFirstAccount!: (v: unknown) => void;
    mocks.accountState
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstAccount = resolve;
          }),
      )
      .mockResolvedValueOnce({
        funded: true,
        sharesRaw,
        tokens: f.bundle.profile.assets.map((a) => ({
          asset: a.asset,
          trusted: true,
        })),
      });

    mocks.latestLedger.mockResolvedValue({
      sequence: f.ledger.sequence,
      timestamp: f.ledger.timestamp,
    });
    mocks.loadDeployment.mockResolvedValue(undefined);
    mocks.quoteExit.mockResolvedValue({
      sharesRaw,
      withdrawnRaw: f.draft.intent.min_withdraw,
      swappedRaw: f.draft.intent.min_swap,
      receiveRaw,
      ledger: f.ledger.sequence,
      timestamp: f.ledger.timestamp,
    });
    mocks.prepareExit.mockResolvedValue({
      ...f.review,
      expectedReceiveRaw: receiveRaw,
      feeMaximumStroops: "123456",
    });

    const older = new AbortController();
    const newer = new AbortController();

    const olderPromise = withdrawalReadiness(
      f.bundle,
      server,
      owner,
      50,
      older.signal,
    );
    const newerPromise = withdrawalReadiness(
      f.bundle,
      server,
      owner,
      50,
      newer.signal,
    );

    older.abort();
    await expect(olderPromise).rejects.toMatchObject({ name: "AbortError" });

    // Resolving the old provider promise late does not trigger extra reads for older.
    releaseFirstAccount({
      funded: true,
      sharesRaw,
      tokens: [],
    });

    const result = await newerPromise;
    expect(result.status).toBe("full");
    expect(result.reason).toBe("FullFlowTested");
    expect(result.holdingsRaw).toBe(sharesRaw);
    expect(result.testedSharesRaw).toBe(sharesRaw);
    expect(result.estimatedReceiveRaw).toBe(receiveRaw);
    expect(result.minimumReceiveRaw).toBe("896216325846729003");
    expect(result.feeMaximumStroops).toBe("123456");
    expect(typeof result.holdingsRaw).toBe("string");
    expect(typeof result.estimatedReceiveRaw).toBe("string");
    expect(typeof result.minimumReceiveRaw).toBe("string");
    expect("signedXdr" in result).toBe(false);
    expect("txHash" in result).toBe(false);
    expect(mocks.quoteExit).toHaveBeenCalledTimes(1);
    expect(mocks.prepareExit).toHaveBeenCalledTimes(1);
  });

  it("stops immediately when given an already-aborted signal", async () => {
    const f = sdkFixture();
    const controller = new AbortController();
    controller.abort();

    await expect(
      withdrawalReadiness(
        f.bundle,
        server,
        f.key.publicKey(),
        50,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.accountState).not.toHaveBeenCalled();
    expect(mocks.quoteExit).not.toHaveBeenCalled();
  });

  it("propagates real provider failures when the caller has not canceled", async () => {
    const f = sdkFixture();
    const controller = new AbortController();

    mocks.accountState.mockRejectedValueOnce(
      new MierkhatError("RpcUnavailable", "rpc.unavailable", true),
    );

    const res = await withdrawalReadiness(
      f.bundle,
      server,
      f.key.publicKey(),
      50,
      controller.signal,
    );
    expect(res.status).toBe("unknown");
    expect(res.reason).toBe("RpcUnavailable");
  });
});
