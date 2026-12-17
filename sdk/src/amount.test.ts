import { describe, it, expect } from "vitest";
import {
  I128_MAX,
  MierkhatError,
  compareAmount,
  formatAmount,
  parseAmount,
  rawAmount,
} from "./amount.js";
import {
  FEE_DECIMALS,
  feeDisplay,
  formatFeeStroops,
  toFeeStroops,
} from "./index.js";
import { sdkFixture } from "./test-fixture.js";

function expectSdkError(fn: () => unknown, code: string, copyKey: string) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MierkhatError);
  const err = caught as MierkhatError;
  expect(err.code).toBe(code);
  expect(err.copyKey).toBe(copyKey);
}

describe("amount formatting, validation, and comparison", () => {
  it("keeps ungrouped default and formats opt-in grouped amounts for high precision and small values", () => {
    // Existing valid input remains ungrouped by default
    expect(formatAmount("9007199254740993", 7)).toBe("900719925.4740993");
    expect(formatAmount("9007199254740993", 7, { group: false })).toBe(
      "900719925.4740993",
    );
    expect(formatAmount("9007199254740993", 7, { group: true })).toBe(
      "900,719,925.4740993",
    );

    // High precision and I128_MAX boundary
    expect(formatAmount(I128_MAX.toString(), 7, { group: true })).toBe(
      "17,014,118,346,046,923,173,168,730,371,588.4105727",
    );
    expect(formatAmount(I128_MAX.toString(), 38, { group: true })).toBe(
      "1.70141183460469231731687303715884105727",
    );
    expect(formatAmount(I128_MAX.toString(), 0, { group: true })).toBe(
      "170,141,183,460,469,231,731,687,303,715,884,105,727",
    );

    // Small values
    expect(formatAmount("0", 7, { group: true })).toBe("0");
    expect(formatAmount("1", 7, { group: true })).toBe("0.0000001");
    expect(formatAmount("999", 0, { group: true })).toBe("999");
    expect(formatAmount("1000", 0, { group: true })).toBe("1,000");
    expect(formatAmount("12345670000000", 7, { group: true, separator: "_" })).toBe(
      "1_234_567",
    );

    // Raw strings and parser still reject grouped or approximate input
    expectSdkError(() => parseAmount("1,000", 7), "BadAmount", "input.invalid");
    expectSdkError(
      () => formatAmount("1,000", 7, { group: true }),
      "BadAmount",
      "input.invalid",
    );
    expectSdkError(
      () => formatAmount("1000", 7, { group: true, separator: "" }),
      "BadAmount",
      "input.invalid",
    );
    expectSdkError(
      () => formatAmount("1000", 7, { group: true, separator: "0" }),
      "BadAmount",
      "input.invalid",
    );
    expectSdkError(
      () => formatAmount((I128_MAX + 1n).toString(), 7, { group: true }),
      "Overflow",
      "input.too_large",
    );
  });

  it("uses matching MierkhatError code and copyKey for invalid decimals in both parser and formatter", () => {
    expect(parseAmount("900719925.4740993", 7)).toBe("9007199254740993");
    expect(formatAmount("9007199254740993", 7)).toBe("900719925.4740993");

    for (const badDecimals of [-1, 39, 1.5, Number.NaN]) {
      expectSdkError(
        () => parseAmount("1", badDecimals),
        "Decimals",
        "input.invalid",
      );
      expectSdkError(
        () => formatAmount("1", badDecimals),
        "Decimals",
        "input.invalid",
      );
    }

    // Boundary valid decimals (0 and 38)
    expect(parseAmount("1", 0)).toBe("1");
    expect(formatAmount("1", 0)).toBe("1");
    expect(parseAmount("1", 38)).toBe((10n ** 38n).toString());
    expect(formatAmount((10n ** 38n).toString(), 38)).toBe("1");
  });

  it("compares exact amounts across differing decimal scales with integer arithmetic", () => {
    // Equality across scales
    expect(
      compareAmount({ raw: "100", decimals: 2 }, { raw: "10000000", decimals: 7 }),
    ).toBe(0);
    expect(
      compareAmount({ raw: "0", decimals: 0 }, { raw: "0", decimals: 18 }),
    ).toBe(0);

    // Mixed precision ordering
    expect(
      compareAmount({ raw: "15", decimals: 1 }, { raw: "14999999", decimals: 7 }),
    ).toBe(1);
    expect(
      compareAmount({ raw: "1", decimals: 38 }, { raw: "1", decimals: 0 }),
    ).toBe(-1);

    // One-unit difference beyond Number.MAX_SAFE_INTEGER
    const beyondSafeA = 9007199254740992n;
    const beyondSafeB = 9007199254740993n;
    expect(
      compareAmount(
        { raw: beyondSafeB.toString(), decimals: 7 },
        { raw: beyondSafeA.toString(), decimals: 7 },
      ),
    ).toBe(1);
    expect(
      compareAmount(
        { raw: (beyondSafeA * 100n).toString(), decimals: 2 },
        { raw: (beyondSafeA * 10n ** 7n + 1n).toString(), decimals: 7 },
      ),
    ).toBe(-1);
    expect(
      compareAmount(
        { raw: (I128_MAX - 1n).toString(), decimals: 18 },
        { raw: I128_MAX.toString(), decimals: 18 },
      ),
    ).toBe(-1);

    // Invalid and boundary inputs
    expectSdkError(
      () =>
        compareAmount(
          { raw: "1", decimals: 39 },
          { raw: "1", decimals: 7 },
        ),
      "Decimals",
      "input.invalid",
    );
    expectSdkError(
      () =>
        compareAmount(
          { raw: (I128_MAX + 1n).toString(), decimals: 7 },
          { raw: "1", decimals: 7 },
        ),
      "Overflow",
      "input.too_large",
    );
    expect(rawAmount(I128_MAX.toString())).toBe(I128_MAX);
  });
});

describe("fee display without token unit reuse", () => {
  it("formats fee stroops in 7-decimal XLM regardless of settlement or share decimals", () => {
    const f = sdkFixture(true);
    // Alter shareDecimals and settlement token decimals away from 7 to ensure no leakage.
    f.bundle.shareDecimals = 18;
    f.bundle.tokens[0]!.decimals = 6;
    f.bundle.migration!.destinationShareDecimals = 9;

    const stroops = toFeeStroops(f.review.feeMaximumStroops);
    expect(FEE_DECIMALS).toBe(7);
    expect(formatFeeStroops(stroops)).toBe("0.0001");
    expect(feeDisplay(f.bundle.feeCeilingStroops)).toEqual({
      stroops: "1000000",
      xlm: "0.1",
      decimals: 7,
      unit: "XLM",
    });
    expect(formatFeeStroops("0")).toBe("0");
    expect(() => toFeeStroops("-1")).toThrow();
    expect(() => toFeeStroops("1.5")).toThrow();
  });
});
