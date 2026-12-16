import { describe, expect, it } from "vitest";
import { FEE_DECIMALS, feeDisplay, formatFeeStroops, toFeeStroops } from "./index.js";
import { sdkFixture } from "./test-fixture.js";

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
