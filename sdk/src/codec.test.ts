import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Transaction, xdr } from "@stellar/stellar-sdk";
import {
  bundleProfileHash,
  bundleProfileScVal,
  decodeIntent,
  hex,
  intentScVal,
  jsonSafe,
  profileScVal,
  spec,
  unhex,
} from "./codec.js";
import type { DeploymentBundle, ExitIntent, RouteProfile } from "./model.js";
import { sdkFixture } from "./test-fixture.js";

function udt(name: string) {
  return xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
}

describe("ABI vector source annotations and byte-for-byte regeneration", () => {
  it("annotates committed ABI fixtures with generating tool and ABI domain", () => {
    for (const file of ["../fixtures/host.json", "../fixtures/testnet-auth.json"]) {
      const fixture = JSON.parse(
        readFileSync(new URL(file, import.meta.url), "utf8"),
      );
      expect(fixture.source).toEqual(
        expect.objectContaining({
          tool: expect.any(String),
          abiDomain: "exit",
          spec: "sdk/src/generated/spec.json",
        }),
      );
      expect(fixture.source.tool.length).toBeGreaterThan(0);
    }
  });

  it("regenerates host.json RouteProfile, ExitIntent and ExitReceipt XDR byte for byte via codec", () => {
    const vector = JSON.parse(
      readFileSync(new URL("../fixtures/host.json", import.meta.url), "utf8"),
    );

    const rawProfile = jsonSafe(
      spec.scValToNative(
        xdr.ScVal.fromXDR(unhex(vector.profile_xdr_hex)),
        udt("RouteProfile"),
      ),
    ) as Omit<RouteProfile, "assets"> & {
      assets: Array<{ asset: string; pair: Array<RouteProfile["vault"]> }>;
    };
    const profile: RouteProfile = {
      ...rawProfile,
      assets: rawProfile.assets.map((a) => ({
        asset: a.asset,
        pair: a.pair[0] ?? null,
      })),
    };
    expect(hex(profileScVal(profile).toXDR())).toBe(vector.profile_xdr_hex);

    const intent = jsonSafe(
      spec.scValToNative(
        xdr.ScVal.fromXDR(unhex(vector.intent_xdr_hex)),
        udt("ExitIntent"),
      ),
    ) as ExitIntent;
    expect(hex(intentScVal(intent).toXDR())).toBe(vector.intent_xdr_hex);

    const receiptNative = spec.scValToNative(
      xdr.ScVal.fromXDR(unhex(vector.receipt_xdr_hex)),
      udt("ExitReceipt"),
    );
    expect(
      hex(spec.nativeToScVal(receiptNative, udt("ExitReceipt")).toXDR()),
    ).toBe(vector.receipt_xdr_hex);
  });

  it("regenerates testnet-auth.json serialized intent argument and profile hash byte for byte", () => {
    const vector = JSON.parse(
      readFileSync(
        new URL("../fixtures/testnet-auth.json", import.meta.url),
        "utf8",
      ),
    ) as {
      bundle: DeploymentBundle;
      authFixture: { unsignedXdr: string; intent: ExitIntent };
    };

    expect(bundleProfileHash(vector.bundle)).toBe(vector.bundle.profileHash);

    const tx = new Transaction(
      vector.authFixture.unsignedXdr,
      vector.bundle.networkPassphrase,
    );
    const op = tx.operations[0];
    expect(op?.type).toBe("invokeHostFunction");
    if (
      op?.type !== "invokeHostFunction" ||
      op.func.type !== "hostFunctionTypeInvokeContract"
    )
      throw new Error("Expected invokeContract operation");

    const argScVal = op.func.invokeContract.args[0]!;
    expect(hex(intentScVal(vector.authFixture.intent).toXDR())).toBe(
      hex(argScVal.toXDR()),
    );
    expect(decodeIntent(argScVal, vector.bundle)).toEqual(
      vector.authFixture.intent,
    );
  });

  it("regenerates migration domain profile and intent XDR byte for byte", () => {
    const f = sdkFixture(true);
    const profileBytes = bundleProfileScVal(f.bundle).toXDR();
    const intentBytes = intentScVal(f.draft.intent).toXDR();
    expect(decodeIntent(xdr.ScVal.fromXDR(intentBytes), f.bundle)).toEqual(
      f.draft.intent,
    );
    expect(hex(bundleProfileScVal(f.bundle).toXDR())).toBe(hex(profileBytes));
    expect(hex(intentScVal(f.draft.intent).toXDR())).toBe(hex(intentBytes));
  });
});
