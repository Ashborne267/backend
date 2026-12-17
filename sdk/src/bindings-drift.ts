import { xdr } from "@stellar/stellar-sdk";

interface SpecField {
  name: string;
  type: unknown;
}

interface SpecStruct {
  name: string;
  fields: SpecField[];
}

function mapSpecType(typeDef: unknown): string {
  if (typeof typeDef === "string") {
    switch (typeDef) {
      case "address":
      case "string":
      case "symbol":
        return "string";
      case "bytes":
        return "Uint8Array";
      case "bool":
        return "boolean";
      case "void":
        return "void";
      case "u32":
      case "u64":
      case "i128":
        return typeDef;
      case "i32":
        return "number";
      case "i64":
      case "u128":
        return "bigint";
      default:
        throw new Error(`Unsupported Soroban spec primitive type: ${typeDef}`);
    }
  }
  if (typeDef && typeof typeDef === "object") {
    const obj = typeDef as Record<string, any>;
    if ("bytes_n" in obj) return "Uint8Array";
    if ("vec" in obj) return `Array<${mapSpecType(obj.vec.element_type)}>`;
    if ("option" in obj) return `Option<${mapSpecType(obj.option.value_type)}>`;
    if ("udt" in obj) return String(obj.udt.name);
    if ("map" in obj) {
      return `Map<${mapSpecType(obj.map.key_type)}, ${mapSpecType(obj.map.value_type)}>`;
    }
    if ("tuple" in obj && Array.isArray(obj.tuple.value_types)) {
      return `[${obj.tuple.value_types.map(mapSpecType).join(", ")}]`;
    }
  }
  throw new Error(`Unsupported Soroban spec type: ${JSON.stringify(typeDef)}`);
}

/** Render TypeScript interfaces deterministically from base64-encoded ScSpecEntry XDR entries. */
export function renderTypesFromSpec(specBase64Entries: string[]): string {
  const structs: SpecStruct[] = [];
  for (const encoded of specBase64Entries) {
    const entry = xdr.ScSpecEntry.fromXDR(encoded, "base64");
    const plain = JSON.parse(JSON.stringify(entry)) as {
      udt_struct_v0?: SpecStruct;
    };
    if (plain.udt_struct_v0) {
      structs.push(plain.udt_struct_v0);
    }
  }

  const blocks = structs.map((s) => {
    const fields = s.fields
      .map((f) => `  ${f.name}: ${mapSpecType(f.type)};`)
      .join("\n");
    return `export interface ${s.name} {\n${fields}\n}`;
  });

  return (
    '// Generated from compiled guard ABI. Do not edit.\n' +
    'import type { u32, u64, i128, Option } from "@stellar/stellar-sdk/contract";\n' +
    blocks.join("\n\n") +
    "\n"
  );
}

/** Produce a concise line-by-line diff between regenerated and committed text. */
export function formatLineDiff(
  label: string,
  regenerated: string,
  committed: string,
): string {
  if (regenerated === committed) return "";
  const expectedLines = regenerated.split("\n");
  const actualLines = committed.split("\n");
  const maxLines = Math.max(expectedLines.length, actualLines.length);
  const hunks: string[] = [`--- ${label} (committed)`, `+++ ${label} (regenerated)`];
  for (let i = 0; i < maxLines; i++) {
    const exp = expectedLines[i];
    const act = actualLines[i];
    if (exp !== act) {
      hunks.push(`@@ line ${i + 1} @@`);
      if (act !== undefined) hunks.push(`-${act}`);
      if (exp !== undefined) hunks.push(`+${exp}`);
    }
  }
  return hunks.join("\n");
}

export interface BindingsDriftResult {
  ok: boolean;
  regeneratedTypes: string;
  diff: string;
}

/** Compare committed generated bindings against bindings regenerated from recorded ABI inputs. */
export function checkBindingsDrift(input: {
  specEntries: string[];
  committedTypes: string;
  committedSpecRaw?: string;
  regeneratedSpecRaw?: string;
}): BindingsDriftResult {
  const regeneratedTypes = renderTypesFromSpec(input.specEntries);
  const diffs: string[] = [];

  if (
    input.committedSpecRaw !== undefined &&
    input.regeneratedSpecRaw !== undefined
  ) {
    const specDiff = formatLineDiff(
      "src/generated/spec.json",
      input.regeneratedSpecRaw,
      input.committedSpecRaw,
    );
    if (specDiff) diffs.push(specDiff);
  }

  const typesDiff = formatLineDiff(
    "src/generated/types.ts",
    regeneratedTypes,
    input.committedTypes,
  );
  if (typesDiff) diffs.push(typesDiff);

  return {
    ok: diffs.length === 0,
    regeneratedTypes,
    diff: diffs.join("\n"),
  };
}

/** Throw a diagnostic error when generated bindings have drifted from the recorded ABI inputs. */
export function assertNoBindingsDrift(result: BindingsDriftResult): void {
  if (result.ok) return;
  throw new Error(
    `Generated SDK bindings drift detected (committed files were not modified):\n${result.diff}`,
  );
}
