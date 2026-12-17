# Operations

## Environment

`pnpm dev` and `pnpm start` load `.env` (`src/server.ts` via `src/config.ts`). `pnpm local` (`scripts/local.ts`) does not load `.env`; it generates local credentials in `.tooling/local/config.json`, sets `DATABASE_URL` and `PAYLOAD_KEY`, defaults `ALLOWED_ORIGINS` and optional `TESTNET_FAUCET_KEY_FILE`, and then imports `src/server.ts`. Serverless deployments (`api/index.js`) import `dist/server.js` with `VERCEL=1`. Keep credentials outside version control.

Malformed optional booleans, ports, and durations fail startup immediately and report only the invalid variable name in the error output.

| Variable | Requirement / Default | Runtime mode | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Required; auto-set by `scripts/local.ts` | `local` (auto-set), `server`, `serverless`, `migrate` | PostgreSQL connection URL |
| `PAYLOAD_KEY` | Required (64 lowercase hex chars); auto-set by `scripts/local.ts` | `local` (auto-set), `server`, `serverless` | 32-byte encryption key for signed payloads |
| `POSTGRES_PASSWORD` | Required by `compose.yaml` | `compose` only | Password for the provided Compose PostgreSQL service |
| `ALLOWED_ORIGINS` | Optional; defaults to `http://localhost:5173` (`server`/`serverless`) or localhost/127.0.0.1 ports `5173,4173` (`local`) | `local`, `server`, `serverless` | Comma-separated allowed CORS origins |
| `TESTNET_RPC_URLS` | Optional; defaults to `https://soroban-testnet.stellar.org` | `local`, `server`, `serverless` | Comma-separated fixed trusted testnet RPC endpoints |
| `LOCAL_RPC_URLS` | Optional; defaults to `http://127.0.0.1:8000/soroban/rpc` | `local`, `server`, `serverless` | Comma-separated endpoints for explicitly configured local-network profiles |
| `DEPLOYMENT_REGISTRY` | Optional; defaults to `sdk/deployments/index.json` | `local`, `server`, `serverless` | Path to deployment registry JSON |
| `HOST` | Optional; defaults to `127.0.0.1` | `local`, `server` (ignored when `VERCEL=1`) | Listen host for the standalone HTTP server |
| `PORT` | Optional (`1`–`65535`); defaults to `3001` | `local`, `server` (ignored when `VERCEL=1`) | Listen port for the standalone HTTP server |
| `VERCEL` | Optional boolean (`0`/`1`/`true`/`false`); defaults to `false` | `local`, `server`, `serverless` (`1` on Vercel) | Enables serverless mode (no listener/`setInterval`, `trustProxy`, 3-conn PG pool) |
| `TESTNET_FAUCET_KEY_FILE` | Optional; no default (`local` checks `.tooling/testnet/keys.json`) | `local`, `server`, `serverless` (ignored if `TESTNET_FAUCET_SECRET` is set) | Mode-0600 issuer JSON file containing `admin` |
| `TESTNET_FAUCET_SECRET` | Optional; no default (takes precedence over `TESTNET_FAUCET_KEY_FILE`) | `local`, `server`, `serverless` | Server-only dedicated testnet issuer key |
| `CRON_SECRET` | Optional at startup; required to authorize `/v1/internal/run` | `local`, `server`, `serverless` | Dedicated bearer capability for the authenticated scheduled job endpoint |
| `WORKERS_ENABLED` | Optional boolean (`0`/`1`/`true`/`false`); defaults to `true` (`1`) | `local`, `server`, `serverless` | `0`/`false` pauses worker sends for maintenance |
| `WORKER_INTERVAL_MS` | Optional positive duration (`ms`/`s`/`m` or integer ms); defaults to `1000` | `local`, `server` (unused in `serverless`) | Standalone server worker polling interval |
| `PRUNE_INTERVAL_MS` | Optional positive duration (`ms`/`s`/`m` or integer ms); defaults to `60000` | `local`, `server` (unused in `serverless`) | Standalone server retention pruning interval |
| `PG_CONNECTION_TIMEOUT_MS` | Optional positive duration (`ms`/`s`/`m` or integer ms); defaults to `5000` | `local`, `server`, `serverless` | PostgreSQL pool connection timeout |
| `PG_STATEMENT_TIMEOUT_MS` | Optional positive duration (`ms`/`s`/`m` or integer ms); defaults to `10000` | `local`, `server`, `serverless` | PostgreSQL statement timeout |

Generate the encryption key with `openssl rand -hex 32`. Back it up securely with the database and preserve it across restarts. Replacing it while unresolved payloads exist prevents their decryption. It must never appear in browser configuration or logs.

`pnpm local` creates persistent storage/random credentials in this standalone checkout's ignored `.tooling/local/`. The original combined workspace retains its root storage. Embedded PostgreSQL needs a non-root Linux user. Production should use external PostgreSQL and the built server.

## Testnet issuer

Configure the real issuer matching the pinned assets. No key is shipped; missing configuration disables issuance. The faucet serializes the issuer sequence, makes actual classic asset payments, allows one allocation of each configured token per account per 24 hours and enforces a daily global cap. Friendbot native funding is separate. Never configure a personal wallet as the issuer.

## Hosting

Install the frozen lockfile and run `pnpm build`. Put TLS in front and expose `/v1` on the frontend's origin. Preserve the 256 KiB request limit, restrict origins and reject client-selected RPC targets. Set `HOST` for container networking where necessary. `/v1/health` checks database access; `/v1/openapi.json` provides current schemas. SIGTERM waits for active reconciliation and closes database connections.

All Fastify responses under `/v1` (including `/v1/health` on both `200` and `503`, `/v1/openapi.json`, ordinary JSON endpoints, and error responses) set `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `X-Robots-Tag: noindex, nofollow` via the `onSend` hook in `src/app.ts`.

Intentional exemption: [public/robots.txt](../public/robots.txt) (`User-agent: *`, `Disallow: /`) is a static crawler-policy asset served by edge/static hosting outside Fastify and therefore does not pass through the `onSend` hook.

## Vercel

`vercel.json` deploys the Node adapter in `api/index.js`; `/v1` requests reach the same Fastify routes and retain the 256 KiB body limit. Vercel provides TLS and trusted forwarding headers. The adapter uses a three-connection PostgreSQL pool attached to the function lifecycle. Configure a separate production database, the existing registry, `PAYLOAD_KEY`, `ALLOWED_ORIGINS=https://mierkhat.vercel.app` and the optional dedicated issuer secret in backend environment variables only. Use a direct PostgreSQL URL for session advisory locks during migrations. Build before running `pnpm typecheck:api`.

Vercel mode starts no permanent timer or listener. Submissions, transaction lookups and watch requests schedule a shared background window of four leased cycles, fifteen seconds apart. The existing database claims and compare-and-set updates still control exact retries. The authenticated `/v1/internal/run` GET/POST route runs the same bounded work and retention pruning. It rejects every request unless its bearer token matches `CRON_SECRET`.

The checked-in daily Vercel cron provides retention housekeeping on Hobby. Provision a dedicated free Upstash QStash scheduler and call the internal endpoint every two minutes for unattended reconciliation and watch checks; forward the dedicated bearer capability and keep retries bounded. Hobby cron alone does not provide frequent unattended checks. No scheduler signs transactions or obtains a user's wallet key. The ordinary standalone server retains its one-second workers, periodic pruning and graceful shutdown.

## Recovery and retention

Encrypted signed payloads and idempotency keys expire after 24 hours. Terminal evidence immediately removes signed bytes. Unsigned reviews are pruned 24 hours after expiry. Terminal tracking is retained for 90 days; unresolved public hashes remain for reconciliation. Expired signatures are not proof of prior failure.

Restart with the same database, payload key and registry so workers can resume exact attempts. Do not request a replacement signature while the original remains uncertain. Disabling construction does not pause an immutable on-chain guard. New profiles need verified pins, client authorization and their own acceptance evidence. Mainnet remains disabled.

## Stellar testnet reset checklist

When Stellar resets the public testnet ledger, previously deployed contracts, issuer accounts, and transaction history are wiped while `TESTNET_RPC_URLS`, `sdk/deployments/index.json`, and retained database/client receipt references still point to pre-reset state. Follow this sequence before re-enabling traffic:

1. **Pause workers and revalidate provider identity**:
   - Set `WORKERS_ENABLED=0` so background reconciliation and watch cycles (`src/jobs.ts`) do not run against a partially reset RPC.
   - Confirm `TESTNET_RPC_URLS` points to updated post-reset endpoints. `Providers.run` (`src/providers.ts`) checks `server.getNetwork()` against `"Test SDF Network ; September 2015"` (`Provider network mismatch`) and `latestLedger(server)` within 60 seconds (`Provider ledger stale`), cooling down failing endpoints for 30 seconds before a single half-open probe.
   - Verify `GET /v1/health` returns `200` (`{ status: "ready", enabledDeployments }`) and `GET /v1/network` returns fresh post-reset ledger metadata.
2. **Rotate configuration epochs and deployment records**:
   - Do not reuse a pre-reset `epoch` with new contract addresses. Mark wiped pre-reset entries in `sdk/deployments/index.json` (or `DEPLOYMENT_REGISTRY`) with `"enabled": false`, deploy new contracts, and add new `epoch` records with `"enabled": true`, `"reviewed": true`, updated `guard`, `guardWasmHash`, `profile`, and recomputed `profileHash` (`profileHash` / `bundleProfileHash` in `sdk/src/codec.ts`).
   - Validate the registry and rebuild the SDK before restarting the API:
     ```sh
     pnpm --filter @mierkhat/sdk check:deployments
     pnpm --filter @mierkhat/sdk build
     ```
     `check:deployments` (`sdk/scripts/check-deployments.ts`) enforces unique `environment:epoch` keys, `bundleSchema`, `validateBundle(b, "read")`, and `validateBundle(b)` for enabled records. `verifyReview` (`sdk/src/policy.ts`) rejects reviews from prior epochs with `DraftDomain`.
3. **Reconcile retained public receipt references**:
   - Pre-reset hashes retained in PostgreSQL (`src/store.ts`) or browser `RecoveryStorage` (`mierkhat.pending.<env>.<hash>` / `mierkhat.terminal.<env>.<hash>` in `sdk/src/recovery.ts`) will return `NOT_FOUND` from `server.getTransaction(hash)` after a reset; `decodeKnownReceipt` (`sdk/src/rpc.ts`) reports `state: "unknown"` (unless an archive lookup resolves) and never fabricates terminal status.
   - Keep retired pre-reset records in `sdk/deployments/index.json` with `"enabled": false` so `GET /v1/transactions/:hash` (`src/app.ts`) can still resolve known `guard` addresses in `"read"` mode without permitting new signing.
   - Re-fund/reconfigure the dedicated testnet issuer (`TESTNET_FAUCET_KEY_FILE` / `TESTNET_FAUCET_SECRET`) for the new asset contracts, then re-enable `WORKERS_ENABLED`.

Reproducible local checks (verified in this repository without live testnet credentials):

```sh
pnpm --filter @mierkhat/sdk check:deployments
pnpm test
pnpm --filter @mierkhat/sdk test
```

`src/providers.test.ts` verifies network mismatch, stale-ledger rejection, and half-open probing; `src/app.test.ts` verifies `/v1/health` and `/v1/environments`; `sdk/src/security.test.ts` and `sdk/src/recovery.test.ts` verify `DraftDomain` epoch isolation and recovery-record handling. Live post-reset contract redeployment and RPC probing against a freshly reset Stellar testnet are not reproduced in this standalone offline check.
