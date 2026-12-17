/** Verify @mierkhat/sdk package exports from a packed tarball in an external TypeScript consumer fixture. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sdkDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(sdkDir, "..");

function resolvePackageBin(name: string): string {
  const candidates = [
    join(sdkDir, "node_modules", ".bin", name),
    join(repoDir, "node_modules", ".bin", name),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(`Missing binary ${name} in node_modules`);
  }
  return found;
}

function resolveNodeModule(pkg: string): string {
  const candidates = [
    join(sdkDir, "node_modules", pkg),
    join(repoDir, "node_modules", pkg),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(`Missing dependency ${pkg} in node_modules`);
  }
  return found;
}

const tscBin = resolvePackageBin("tsc");
const workDir = await mkdtemp(join(tmpdir(), "mierkhat-sdk-export-check-"));

try {
  // Ensure dist/ is up to date before packing.
  execFileSync(tscBin, [], { cwd: sdkDir, stdio: "inherit" });

  const packDir = join(workDir, "pack");
  await mkdir(packDir, { recursive: true });
  const packOut = execFileSync(
    "pnpm",
    ["pack", "--pack-destination", packDir],
    { cwd: sdkDir, encoding: "utf8" },
  );
  const tgzLine = packOut
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((line) => line.endsWith(".tgz"));
  if (!tgzLine) {
    throw new Error(`Unexpected pnpm pack output:\n${packOut}`);
  }
  const tarball = resolve(packDir, tgzLine);

  const consumerDir = join(workDir, "consumer");
  const consumerModules = join(consumerDir, "node_modules");
  const installedSdkDir = join(consumerModules, "@mierkhat", "sdk");
  await mkdir(join(consumerDir, "src"), { recursive: true });
  await mkdir(installedSdkDir, { recursive: true });

  execFileSync(
    "tar",
    ["-xzf", tarball, "-C", installedSdkDir, "--strip-components=1"],
    { stdio: "inherit" },
  );

  // Link runtime and type dependencies from the workspace without touching source aliases.
  await symlink(resolveNodeModule("@stellar"), join(consumerModules, "@stellar"), "dir");
  await symlink(resolveNodeModule("zod"), join(consumerModules, "zod"), "dir");
  await mkdir(join(consumerModules, "@types"), { recursive: true });
  await symlink(
    resolveNodeModule("@types/node"),
    join(consumerModules, "@types", "node"),
    "dir",
  );

  await writeFile(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "mierkhat-sdk-external-consumer",
        private: true,
        type: "module",
      },
      null,
      2,
    ) + "\n",
  );

  await writeFile(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          resolveJsonModule: true,
          outDir: "dist",
          rootDir: "src",
          types: ["node"],
        },
        include: ["src/normal.ts"],
      },
      null,
      2,
    ) + "\n",
  );

  await writeFile(
    join(consumerDir, "src", "normal.ts"),
    `import { readFile } from "node:fs/promises";
import {
  bundleSchema,
  ExitController,
  formatAmount,
  parseAmount,
  validateBundle,
  type DeploymentBundle,
} from "@mierkhat/sdk";

const rawRegistry = JSON.parse(
  await readFile(
    new URL("../node_modules/@mierkhat/sdk/deployments/index.json", import.meta.url),
    "utf8",
  ),
) as unknown[];

const bundle: DeploymentBundle = bundleSchema.parse(rawRegistry[0]);
validateBundle(bundle, "read");

const parsedAmount = parseAmount("12.34", 7);
const formattedAmount = formatAmount(parsedAmount, 7);
if (parsedAmount !== "123400000" || formattedAmount !== "12.34") {
  throw new Error("Unexpected amount roundtrip");
}

const controller = new ExitController();
controller.invalidate();

let rejectedAmbiguousAmount = false;
try {
  parseAmount("1e6", 7);
} catch {
  rejectedAmbiguousAmount = true;
}
if (!rejectedAmbiguousAmount) {
  throw new Error("Expected ambiguous amount to be rejected");
}

let rejectedUnexportedImport = false;
try {
  const internalPath = "@mierkhat/sdk/dist/policy.js";
  await import(internalPath);
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
    rejectedUnexportedImport = true;
  }
}
if (!rejectedUnexportedImport) {
  throw new Error("Expected unexported subpath import to fail with ERR_PACKAGE_PATH_NOT_EXPORTED");
}

console.log(
  JSON.stringify({
    ok: true,
    bundleEpoch: bundle.epoch,
    parsedAmount,
    formattedAmount,
    rejectedAmbiguousAmount,
    rejectedUnexportedImport,
  }),
);
`,
  );

  await writeFile(
    join(consumerDir, "src", "mismatch.ts"),
    `import { verifyReview } from "@mierkhat/sdk/dist/policy.js";
console.log(typeof verifyReview);
`,
  );

  // 1. Normal path: compile and execute external consumer using only public exports.
  execFileSync(tscBin, ["--project", "tsconfig.json"], {
    cwd: consumerDir,
    stdio: "inherit",
  });
  const runtimeOut = execFileSync(
    process.execPath,
    [join(consumerDir, "dist", "normal.js")],
    { cwd: consumerDir, encoding: "utf8" },
  );
  const parsed = JSON.parse(runtimeOut.trim()) as {
    ok: boolean;
    bundleEpoch: string;
    parsedAmount: string;
    formattedAmount: string;
    rejectedAmbiguousAmount: boolean;
    rejectedUnexportedImport: boolean;
  };
  if (!parsed.ok || !parsed.rejectedAmbiguousAmount || !parsed.rejectedUnexportedImport) {
    throw new Error(`Consumer verification failed: ${runtimeOut}`);
  }

  // 2. Purposeful compile-time mismatch: importing an unexported internal path must fail tsc.
  const mismatchRun = spawnSync(
    tscBin,
    [
      "--noEmit",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "src/mismatch.ts",
    ],
    { cwd: consumerDir, encoding: "utf8" },
  );
  if (mismatchRun.status === 0) {
    throw new Error("Expected TypeScript to reject unexported internal path import");
  }

  console.log(
    "PASS external consumer package export verification:",
    JSON.stringify({
      tarball: tgzLine,
      normalPath: parsed,
      compileTimeMismatchExitCode: mismatchRun.status,
    }),
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
