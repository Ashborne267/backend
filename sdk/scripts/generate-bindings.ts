import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { contract } from "@stellar/stellar-sdk";
import {
  assertNoBindingsDrift,
  checkBindingsDrift,
  renderTypesFromSpec,
} from "../src/bindings-drift.js";

const sdkRoot = fileURLToPath(new URL("..", import.meta.url));
const out = resolve(sdkRoot, "src/generated");
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const fromSpec = args.includes("--from-spec");
const wasmArg = args.find((arg) => !arg.startsWith("--"));

if (checkOnly) {
  const committedSpecRaw = readFileSync(resolve(out, "spec.json"), "utf8");
  const committedTypes = readFileSync(resolve(out, "types.ts"), "utf8");
  let specEntries = JSON.parse(committedSpecRaw) as string[];
  let regeneratedSpecRaw: string | undefined;

  if (wasmArg) {
    const spec = contract.Spec.fromWasm(readFileSync(resolve(wasmArg)));
    specEntries = spec.entries.map((e) => e.toXDR("base64"));
    regeneratedSpecRaw = JSON.stringify(specEntries, null, 2) + "\n";
  }

  const result = checkBindingsDrift({
    specEntries,
    committedTypes,
    committedSpecRaw,
    regeneratedSpecRaw,
  });
  assertNoBindingsDrift(result);
  console.log("PASS generated SDK bindings match recorded ABI spec");
} else if (fromSpec) {
  const specEntries = JSON.parse(
    readFileSync(resolve(out, "spec.json"), "utf8"),
  ) as string[];
  writeFileSync(resolve(out, "types.ts"), renderTypesFromSpec(specEntries));
} else {
  const wasm = resolve(
    wasmArg ??
      resolve(
        sdkRoot,
        "../../contracts/target/wasm32v1-none/release/mierkhat_guard.wasm",
      ),
  );
  mkdirSync(out, { recursive: true });
  const spec = contract.Spec.fromWasm(readFileSync(wasm));
  writeFileSync(
    resolve(out, "spec.json"),
    JSON.stringify(
      spec.entries.map((e) => e.toXDR("base64")),
      null,
      2,
    ) + "\n",
  );
  const temp = mkdtempSync(resolve(tmpdir(), "mierkhat-bindings-"));
  try {
    execFileSync(
      "stellar",
      [
        "contract",
        "bindings",
        "typescript",
        "--wasm",
        wasm,
        "--output-dir",
        temp,
        "--overwrite",
      ],
      { stdio: "inherit" },
    );
    const source = readFileSync(resolve(temp, "src/index.ts"), "utf8");
    writeFileSync(
      resolve(out, "types.ts"),
      '// Generated from compiled guard ABI. Do not edit.\nimport type { u32, u64, i128, Option } from "@stellar/stellar-sdk/contract";\n' +
        source
          .slice(
            source.indexOf("export interface CodePin"),
            source.indexOf("export interface Client"),
          )
          .replaceAll("Buffer", "Uint8Array"),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
