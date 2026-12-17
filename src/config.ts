export interface StartupConfig {
  hosted: boolean;
  databaseUrl: string;
  payloadKey: string;
  deploymentRegistry?: string;
  testnetRpcUrls: string[];
  localRpcUrls: string[];
  allowedOrigins: string[];
  testnetFaucetSecret?: string;
  testnetFaucetKeyFile?: string;
  cronSecret?: string;
  workersEnabled: boolean;
  host: string;
  port: number;
  workerIntervalMs: number;
  pruneIntervalMs: number;
  pgConnectionTimeoutMs: number;
  pgStatementTimeoutMs: number;
}

function invalidConfig(name: string): Error {
  return new Error(`Invalid startup configuration for ${name}`);
}

export function parseOptionalBoolean(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean,
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw invalidConfig(name);
}

const DURATION_UNITS: Record<string, number> = {
  "": 1,
  ms: 1,
  s: 1000,
  m: 60_000,
};

export function parseOptionalDurationMs(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const match = /^(\d+)(ms|s|m)?$/i.exec(raw.trim());
  if (!match) throw invalidConfig(name);
  const amount = Number(match[1]);
  const unit = DURATION_UNITS[(match[2] ?? "").toLowerCase()];
  if (unit === undefined) throw invalidConfig(name);
  const ms = amount * unit;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw invalidConfig(name);
  return ms;
}

export function parseOptionalPort(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw invalidConfig(name);
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw invalidConfig(name);
  return port;
}

export function parseStartupConfig(
  env: Record<string, string | undefined> = process.env,
): StartupConfig {
  const databaseUrl = env.DATABASE_URL;
  const payloadKey = env.PAYLOAD_KEY;
  if (!databaseUrl || !payloadKey || !/^[0-9a-f]{64}$/.test(payloadKey)) {
    throw new Error(
      "Set DATABASE_URL and PAYLOAD_KEY (32 byte hex) in the server environment",
    );
  }
  const hosted = parseOptionalBoolean(env, "VERCEL", false);
  const workersEnabled = parseOptionalBoolean(env, "WORKERS_ENABLED", true);
  const port = parseOptionalPort(env, "PORT", 3001);
  const workerIntervalMs = parseOptionalDurationMs(
    env,
    "WORKER_INTERVAL_MS",
    1000,
  );
  const pruneIntervalMs = parseOptionalDurationMs(
    env,
    "PRUNE_INTERVAL_MS",
    60_000,
  );
  const pgConnectionTimeoutMs = parseOptionalDurationMs(
    env,
    "PG_CONNECTION_TIMEOUT_MS",
    5000,
  );
  const pgStatementTimeoutMs = parseOptionalDurationMs(
    env,
    "PG_STATEMENT_TIMEOUT_MS",
    10_000,
  );

  return {
    hosted,
    databaseUrl,
    payloadKey,
    deploymentRegistry: env.DEPLOYMENT_REGISTRY || undefined,
    testnetRpcUrls: (
      env.TESTNET_RPC_URLS ?? "https://soroban-testnet.stellar.org"
    ).split(","),
    localRpcUrls: (
      env.LOCAL_RPC_URLS ?? "http://127.0.0.1:8000/soroban/rpc"
    ).split(","),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? "http://localhost:5173").split(","),
    testnetFaucetSecret: env.TESTNET_FAUCET_SECRET || undefined,
    testnetFaucetKeyFile: env.TESTNET_FAUCET_KEY_FILE || undefined,
    cronSecret: env.CRON_SECRET || undefined,
    workersEnabled,
    host: env.HOST ?? "127.0.0.1",
    port,
    workerIntervalMs,
    pruneIntervalMs,
    pgConnectionTimeoutMs,
    pgStatementTimeoutMs,
  };
}
