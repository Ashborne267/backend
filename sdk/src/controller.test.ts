import { describe, it, expect, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { ExitController, type ReviewLifecycleSnapshot } from "./controller.js";
import type { WalletAdapter } from "./model.js";
import { sdkFixture } from "./test-fixture.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ExitController review lifecycle snapshot", () => {
  it("exposes a discriminated read-only view across draft, prepare, review, signing and signed", async () => {
    const f = sdkFixture();
    const controller = new ExitController();
    const seen: ReviewLifecycleSnapshot["status"][] = [];
    const unsubscribe = controller.subscribe((snap) => seen.push(snap.status));

    expect(controller.snapshot()).toEqual({ status: "idle", generation: 0 });
    expect(Object.isFrozen(controller.snapshot())).toBe(true);

    controller.setDraft(f.draft);
    expect(controller.snapshot().status).toBe("draft");

    const prepareDeferred = deferred<typeof f.review>();
    const preparePromise = controller.prepare(() => prepareDeferred.promise);
    expect(controller.snapshot().status).toBe("preparing");

    prepareDeferred.resolve(f.review);
    await preparePromise;
    const reviewSnap = controller.snapshot();
    expect(reviewSnap.status).toBe("review");
    if (reviewSnap.status === "review") {
      expect(reviewSnap.review.transactionXdr).toBe(f.review.transactionXdr);
      expect(Object.isFrozen(reviewSnap.review)).toBe(true);
    }

    const signDeferred = deferred<string>();
    const wallet: WalletAdapter = {
      identity: async () => ({
        address: f.key.publicKey(),
        networkPassphrase: f.bundle.networkPassphrase,
      }),
      sign: async () => signDeferred.promise,
    };

    const signPromise = controller.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    expect(controller.snapshot().status).toBe("signing");

    f.tx.sign(f.key);
    signDeferred.resolve(f.tx.toXDR());
    const signed = await signPromise;
    expect(signed?.txHash).toBeDefined();

    const signedSnap = controller.snapshot();
    expect(signedSnap.status).toBe("signed");
    if (signedSnap.status === "signed") {
      expect(signedSnap.signed.txHash).toBe(signed?.txHash);
    }
    expect(seen).toEqual([
      "draft",
      "preparing",
      "review",
      "signing",
      "signed",
    ]);
    unsubscribe();
  });

  it("invalidates stale review state when wallet identity or network changes", async () => {
    const f = sdkFixture();
    const controller = new ExitController();
    controller.setDraft(f.draft);
    await controller.prepare(async () => f.review);
    expect(controller.snapshot().status).toBe("review");

    const signSpy = vi.fn();
    const mismatchedWallet: WalletAdapter = {
      identity: async () => ({
        address: Keypair.random().publicKey(),
        networkPassphrase: f.bundle.networkPassphrase,
      }),
      sign: signSpy,
    };

    await expect(
      controller.signExit(
        f.review,
        f.bundle,
        mismatchedWallet,
        async () => f.ledger,
        async () => {},
      ),
    ).rejects.toThrow("Identity");

    expect(controller.snapshot().status).toBe("idle");
    expect(signSpy).not.toHaveBeenCalled();

    // Also test network change after wallet.sign resolves.
    controller.setDraft(f.draft);
    await controller.prepare(async () => f.review);
    let checks = 0;
    f.tx.sign(f.key);
    const networkChangedWallet: WalletAdapter = {
      identity: async () => ({
        address: f.key.publicKey(),
        networkPassphrase:
          checks++ === 0
            ? f.bundle.networkPassphrase
            : "Public Global Stellar Network ; September 2015",
      }),
      sign: async () => f.tx.toXDR(),
    };

    const result = await controller.signExit(
      f.review,
      f.bundle,
      networkChangedWallet,
      async () => f.ledger,
      async () => {},
    );
    expect(result).toBeUndefined();
    expect(controller.snapshot().status).toBe("idle");
  });

  it("cannot revive an invalidated review or produce an extra prompt from a deferred transition", async () => {
    const f = sdkFixture();
    const controller = new ExitController();
    controller.setDraft(f.draft);

    const prep = deferred<typeof f.review>();
    const prepPromise = controller.prepare(() => prep.promise);
    expect(controller.snapshot().status).toBe("preparing");

    controller.invalidate();
    expect(controller.snapshot().status).toBe("idle");

    prep.resolve(f.review);
    expect(await prepPromise).toBeUndefined();
    expect(controller.snapshot().status).toBe("idle");

    // Now test deferred signing transition + invalidation + prompt lock.
    controller.setDraft(f.draft);
    await controller.prepare(async () => f.review);

    const signDef = deferred<string>();
    const promptOpened = deferred<void>();
    const signSpy = vi.fn(() => {
      promptOpened.resolve();
      return signDef.promise;
    });
    const wallet: WalletAdapter = {
      identity: async () => ({
        address: f.key.publicKey(),
        networkPassphrase: f.bundle.networkPassphrase,
      }),
      sign: signSpy,
    };

    const firstSign = controller.signExit(
      f.review,
      f.bundle,
      wallet,
      async () => f.ledger,
      async () => {},
    );
    await promptOpened.promise;
    expect(controller.snapshot().status).toBe("signing");

    controller.invalidate();
    expect(controller.snapshot().status).toBe("idle");

    const other = new ExitController();
    other.setDraft(f.draft);
    await other.prepare(async () => f.review);
    await expect(
      other.signExit(
        f.review,
        f.bundle,
        wallet,
        async () => f.ledger,
        async () => {},
      ),
    ).rejects.toThrow("PromptOpen");
    expect(signSpy).toHaveBeenCalledTimes(1);

    f.tx.sign(f.key);
    signDef.resolve(f.tx.toXDR());
    expect(await firstSign).toBeUndefined();
    expect(controller.snapshot().status).toBe("idle");
  });
});
