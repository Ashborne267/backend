import { describe, it, expect } from "vitest";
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
} from "./codec.js";
import { inspectSigned } from "./submission.js";
import {
  compareTargetCandidates,
  draftForQuote,
  minimumAfterMovement,
} from "./planning.js";
import { I128_MAX, MierkhatError } from "./amount.js";
import type { rpc } from "@stellar/stellar-sdk";
import type { ExitQuote } from "./live.js";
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

function seededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededI128(next: () => number, bits: number): bigint {
  let value = 0n;
  for (let i = 0; i < bits; i += 30) {
    const chunkBits = Math.min(30, bits - i);
    const chunk = BigInt(Math.floor(next() * (1 << chunkBits)));
    value = (value << BigInt(chunkBits)) | chunk;
  }
  return value > 0n ? (value <= I128_MAX ? value : I128_MAX) : 1n;
}

describe("planning monotonicity and per-route candidate comparison", () => {
  it("never raises a projected floor when increasing movement tolerance across boundary i128 and bps inputs", () => {
    const seed = 0x5eed0079;
    const next = seededPrng(seed);
    const boundaryAmounts = [
      "1",
      "2",
      "9999",
      "10000",
      "10001",
      "9007199254740993",
      "900719925474099300",
      (I128_MAX - 1n).toString(),
      I128_MAX.toString(),
    ];
    for (let i = 0; i < 64; i++) {
      const bitWidth = 1 + Math.floor(next() * 127);
      boundaryAmounts.push(seededI128(next, bitWidth).toString());
    }
    const boundaryBps = [1, 2, 10, 50, 250, 499, 500];
    for (const value of boundaryAmounts) {
      for (let i = 0; i < boundaryBps.length - 1; i++) {
        const bpsLow = boundaryBps[i]!;
        const bpsHigh = boundaryBps[i + 1]!;
        const floorLow = minimumAfterMovement(value, bpsLow);
        const floorHigh = minimumAfterMovement(value, bpsHigh);
        expect(typeof floorLow).toBe("string");
        expect(typeof floorHigh).toBe("string");
        if (
          BigInt(floorHigh) > BigInt(floorLow) ||
          BigInt(floorLow) > BigInt(value) ||
          BigInt(floorHigh) < 1n
        ) {
          throw new Error(
            `Monotonicity violation (seed=${seed}, value=${value}, bpsLow=${bpsLow}, bpsHigh=${bpsHigh}, floorLow=${floorLow}, floorHigh=${floorHigh})`,
          );
        }
      }
      const bpsA = 1 + Math.floor(next() * 499);
      const bpsB = bpsA + 1 + Math.floor(next() * (500 - bpsA));
      const floorA = minimumAfterMovement(value, bpsA);
      const floorB = minimumAfterMovement(value, bpsB);
      if (BigInt(floorB) > BigInt(floorA)) {
        throw new Error(
          `Random-pair monotonicity violation (seed=${seed}, value=${value}, bpsLow=${bpsA}, bpsHigh=${bpsB}, floorLow=${floorA}, floorHigh=${floorB})`,
        );
      }
    }

    const f = sdkFixture();
    const deterministicQuote: ExitQuote = {
      sharesRaw: "500000000",
      receiveRaw: "900719925474099300",
      withdrawnRaw: ["450359962737049650"],
      swappedRaw: ["450359962737049650"],
      ledger: f.ledger.sequence,
      timestamp: f.ledger.timestamp,
    };
    const draft50 = draftForQuote(f.bundle, f.key.publicKey(), deterministicQuote, 50);
    const draft150 = draftForQuote(f.bundle, f.key.publicKey(), deterministicQuote, 150);
    expect(BigInt(draft150.intent.min_receive)).toBeLessThanOrEqual(
      BigInt(draft50.intent.min_receive),
    );
    expect(BigInt(draft150.intent.min_withdraw[0]!)).toBeLessThanOrEqual(
      BigInt(draft50.intent.min_withdraw[0]!),
    );
    expect(typeof draft50.intent.min_receive).toBe("string");
    expect("signedXdr" in draft50).toBe(false);
    expect("txHash" in draft50).toBe(false);
  });

  it("preserves per-route reasons in a mixed mocked registry without erasing a valid alternative", async () => {
    const valid = sdkFixture(false);
    const migration = sdkFixture(true);
    const unavailable = sdkFixture(false);
    unavailable.bundle.epoch = "unavailable-epoch-v1";
    const failing = sdkFixture(false);
    failing.bundle.epoch = "failing-epoch-v1";

    const owner = valid.key.publicKey();
    const targetRaw = "9007199254740993";
    const quote: ExitQuote = {
      sharesRaw: "10000000000000000",
      receiveRaw: "9500000000000000",
      withdrawnRaw: ["5000000000000000"],
      swappedRaw: ["4500000000000000"],
      ledger: valid.ledger.sequence,
      timestamp: valid.ledger.timestamp,
    };

    const comparison = await compareTargetCandidates(
      [migration.bundle, unavailable.bundle, failing.bundle, valid.bundle],
      {} as rpc.Server,
      owner,
      targetRaw,
      50,
      async (bundle, _server, routeOwner, routeTarget, bps = 50) => {
        if (bundle.migration) {
          throw new MierkhatError("WithdrawalRoute", "guard.policy");
        }
        if (bundle.epoch === "unavailable-epoch-v1") {
          throw new MierkhatError("TargetUnavailable", "plan.unavailable");
        }
        if (bundle.epoch === "failing-epoch-v1") {
          throw new Error("rpc timeout");
        }
        const draft = draftForQuote(bundle, routeOwner, quote, bps, routeTarget);
        return {
          quote,
          draft,
          review: valid.review,
          targetRaw: routeTarget,
          testedCandidates: 1,
          holdingsRaw: quote.sharesRaw,
        };
      },
    );

    expect(comparison.results.map((r) => ({ epoch: r.epoch, available: r.available, reason: r.reason }))).toEqual([
      { epoch: migration.bundle.epoch, available: false, reason: "WithdrawalRoute" },
      { epoch: "unavailable-epoch-v1", available: false, reason: "TargetUnavailable" },
      { epoch: "failing-epoch-v1", available: false, reason: "ReadUnavailable" },
      { epoch: valid.bundle.epoch, available: true, reason: "TargetAvailable" },
    ]);
    expect(comparison.available).toHaveLength(1);
    const chosen = comparison.available[0]!;
    expect(chosen.epoch).toBe(valid.bundle.epoch);
    expect(typeof chosen.targetRaw).toBe("string");
    expect(chosen.targetRaw).toBe(targetRaw);
    expect(typeof chosen.plan!.holdingsRaw).toBe("string");
    expect(typeof chosen.plan!.quote.receiveRaw).toBe("string");
    expect(typeof chosen.plan!.draft.intent.min_receive).toBe("string");
    expect("signedXdr" in chosen.plan!).toBe(false);
    expect("txHash" in chosen.plan!).toBe(false);
    expect("signedEnvelopeDigest" in chosen.plan!).toBe(false);
  });
});
