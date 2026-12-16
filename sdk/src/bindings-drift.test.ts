import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertNoBindingsDrift,
  checkBindingsDrift,
  renderTypesFromSpec,
} from "./bindings-drift.js";

describe("generated SDK bindings drift check", () => {
  const specEntries = JSON.parse(
    readFileSync(new URL("./generated/spec.json", import.meta.url), "utf8"),
  ) as string[];
  const committedTypes = readFileSync(
    new URL("./generated/types.ts", import.meta.url),
    "utf8",
  );

  it("matches committed types.ts byte-for-byte from recorded spec.json ABI inputs", () => {
    const regenerated = renderTypesFromSpec(specEntries);
    expect(regenerated).toBe(committedTypes);

    const result = checkBindingsDrift({ specEntries, committedTypes });
    expect(result.ok).toBe(true);
    expect(result.diff).toBe("");
    expect(() => assertNoBindingsDrift(result)).not.toThrow();
  });

  it("fails with a nonempty diff without modifying inputs when committed bindings drift", () => {
    const driftedTypes = committedTypes.replace(
      "shares: i128;",
      "shares: u64;",
    );
    const result = checkBindingsDrift({
      specEntries,
      committedTypes: driftedTypes,
    });

    expect(result.ok).toBe(false);
    expect(result.diff).toContain("--- src/generated/types.ts (committed)");
    expect(result.diff).toContain("+++ src/generated/types.ts (regenerated)");
    expect(result.diff).toContain("-  shares: u64;");
    expect(result.diff).toContain("+  shares: i128;");
    expect(() => assertNoBindingsDrift(result)).toThrow(
      /Generated SDK bindings drift detected/,
    );
  });

  it("reports spec.json drift when regenerated spec differs from committed spec", () => {
    const committedSpecRaw = JSON.stringify(specEntries, null, 2) + "\n";
    const modifiedSpecRaw =
      JSON.stringify(specEntries.slice(0, -1), null, 2) + "\n";

    const result = checkBindingsDrift({
      specEntries,
      committedTypes,
      committedSpecRaw: modifiedSpecRaw,
      regeneratedSpecRaw: committedSpecRaw,
    });
    expect(result.ok).toBe(false);
    expect(result.diff).toContain("src/generated/spec.json");
    expect(() => assertNoBindingsDrift(result)).toThrow(/spec\.json/);
  });
});
