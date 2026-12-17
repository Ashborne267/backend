import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ZodError } from "zod";
import { MierkhatError, bundleSchema, validateBundle } from "../src/index.js";

export type DeploymentFailureCategory =
  | "invalid_registry"
  | "schema_error"
  | "duplicate_epoch"
  | "disabled_or_unreviewed"
  | "profile_hash_mismatch"
  | "alias_collision"
  | "invalid_pair_shape"
  | "invalid_migration_assets"
  | "invalid_token_metadata"
  | "invalid_amount"
  | "unknown_error";

export interface DeploymentFailure {
  category: DeploymentFailureCategory;
  code: string;
  message: string;
}

export interface DeploymentEpochResult {
  index: number;
  environment: string | null;
  epoch: string | null;
  enabled: boolean | null;
  ok: boolean;
  failure?: DeploymentFailure;
}

export interface DeploymentVerificationSummary {
  ok: boolean;
  total: number;
  enabled: number;
  passed: number;
  failed: number;
  registryError?: DeploymentFailure;
  epochs: DeploymentEpochResult[];
}

const CODE_TO_CATEGORY: Record<string, DeploymentFailureCategory> = {
  DeploymentDisabled: "disabled_or_unreviewed",
  ProfileHash: "profile_hash_mismatch",
  Alias: "alias_collision",
  MigrationAlias: "alias_collision",
  PairShape: "invalid_pair_shape",
  MigrationAssets: "invalid_migration_assets",
  TokenMetadata: "invalid_token_metadata",
  BadAmount: "invalid_amount",
  Overflow: "invalid_amount",
  Zero: "invalid_amount",
};

function classifyError(error: unknown): DeploymentFailure {
  if (error instanceof ZodError) {
    const first = error.issues[0];
    const path = first?.path.length ? first.path.join(".") + ": " : "";
    return {
      category: "schema_error",
      code: "ZodError",
      message: first ? `${path}${first.message}` : "Invalid deployment schema",
    };
  }
  if (error instanceof MierkhatError) {
    return {
      category: CODE_TO_CATEGORY[error.code] ?? "unknown_error",
      code: error.code,
      message: error.message,
    };
  }
  if (error instanceof Error) {
    return {
      category: "unknown_error",
      code: error.name || "Error",
      message: error.message,
    };
  }
  return {
    category: "unknown_error",
    code: "UnknownError",
    message: String(error),
  };
}

function readMeta(value: unknown): {
  environment: string | null;
  epoch: string | null;
  enabled: boolean | null;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { environment: null, epoch: null, enabled: null };
  }
  const record = value as Record<string, unknown>;
  return {
    environment: typeof record.environment === "string" ? record.environment : null,
    epoch: typeof record.epoch === "string" ? record.epoch : null,
    enabled: typeof record.enabled === "boolean" ? record.enabled : null,
  };
}

export function verifyDeployments(bundles: unknown): DeploymentVerificationSummary {
  if (!Array.isArray(bundles)) {
    return {
      ok: false,
      total: 0,
      enabled: 0,
      passed: 0,
      failed: 0,
      registryError: {
        category: "invalid_registry",
        code: "InvalidRegistry",
        message: "Deployment registry must be an array",
      },
      epochs: [],
    };
  }

  const keys = new Set<string>();
  const epochs: DeploymentEpochResult[] = [];
  let enabled = 0;

  for (let index = 0; index < bundles.length; index++) {
    const value = bundles[index];
    const meta = readMeta(value);
    try {
      const b = bundleSchema.parse(value);
      if (b.enabled) enabled++;
      const key = `${b.environment}:${b.epoch}`;
      if (keys.has(key)) {
        epochs.push({
          index,
          environment: b.environment,
          epoch: b.epoch,
          enabled: b.enabled,
          ok: false,
          failure: {
            category: "duplicate_epoch",
            code: "DuplicateEpoch",
            message: `Duplicate deployment epoch ${key}`,
          },
        });
        continue;
      }
      keys.add(key);
      validateBundle(b, "read");
      if (b.enabled) validateBundle(b);
      epochs.push({
        index,
        environment: b.environment,
        epoch: b.epoch,
        enabled: b.enabled,
        ok: true,
      });
    } catch (error) {
      epochs.push({
        index,
        environment: meta.environment,
        epoch: meta.epoch,
        enabled: meta.enabled,
        ok: false,
        failure: classifyError(error),
      });
    }
  }

  const passed = epochs.filter((e) => e.ok).length;
  const failed = epochs.length - passed;
  return {
    ok: failed === 0,
    total: epochs.length,
    enabled,
    passed,
    failed,
    epochs,
  };
}

export function formatDeploymentsHuman(
  summary: DeploymentVerificationSummary,
): string {
  if (summary.registryError) {
    return `FAIL ${summary.registryError.category}: ${summary.registryError.message}`;
  }
  const header = `${summary.total} known deployment records; ${summary.enabled} enabled for signing.`;
  if (summary.ok) return header;
  const failures = summary.epochs
    .filter((e) => !e.ok && e.failure)
    .map(
      (e) =>
        `  - [${e.index}] ${e.environment ?? "unknown"}:${e.epoch ?? "unknown"} (${e.failure!.category}): ${e.failure!.message}`,
    );
  return [header, `FAIL ${summary.failed} deployment record(s):`, ...failures].join(
    "\n",
  );
}

async function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes("--json");
  const fileIndex = args.indexOf("--file");
  const registryPath =
    fileIndex !== -1 && args[fileIndex + 1]
      ? resolve(process.cwd(), args[fileIndex + 1]!)
      : new URL("../deployments/index.json", import.meta.url);

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(registryPath, "utf8"));
  } catch (error) {
    const summary: DeploymentVerificationSummary = {
      ok: false,
      total: 0,
      enabled: 0,
      passed: 0,
      failed: 0,
      registryError: {
        category: "invalid_registry",
        code: "RegistryReadError",
        message: error instanceof Error ? error.message : String(error),
      },
      epochs: [],
    };
    if (jsonMode) {
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const summary = verifyDeployments(raw);
  if (jsonMode) {
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exitCode = 1;
    return;
  }

  console.log(formatDeploymentsHuman(summary));
  if (!summary.ok) {
    const firstFailure = summary.epochs.find((e) => !e.ok)?.failure;
    throw Error(
      summary.registryError?.message ??
        firstFailure?.message ??
        "Deployment verification failed",
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
