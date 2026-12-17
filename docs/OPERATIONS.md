# Operations

## Environment

`pnpm dev` and `pnpm start` load `.env`. Keep credentials outside version control.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Required PostgreSQL connection URL |
| `PAYLOAD_KEY` | Required 32-byte encryption key as 64 hex characters |
| `POSTGRES_PASSWORD` | Password for the provided Compose service |
| `ALLOWED_ORIGINS` | Comma-separated origins; defaults to localhost:5173 |
| `TESTNET_RPC_URLS` | Fixed trusted testnet RPC endpoints |
| `LOCAL_RPC_URLS` | Endpoints for explicitly configured local-network profiles |
| `DEPLOYMENT_REGISTRY` | Optional absolute deployment-registry path |
| `HOST` / `PORT` | Listen address; defaults to 127.0.0.1:3001 |
| `TESTNET_FAUCET_KEY_FILE` | Optional server-only mode-0600 issuer JSON file with `admin` |
| `TESTNET_FAUCET_SECRET` | Optional server-only dedicated testnet issuer key; takes precedence over the file |
| `CRON_SECRET` | Dedicated bearer capability for the authenticated scheduled job endpoint |
| `WORKERS_ENABLED` | Leave enabled; `0` pauses worker sends for maintenance |

Generate the encryption key with `openssl rand -hex 32`. Back it up securely with the database and preserve it across restarts. Replacing it while unresolved payloads exist prevents their decryption. It must never appear in browser configuration or logs.

`pnpm local` creates persistent storage/random credentials in this standalone checkout's ignored `.tooling/local/`. The original combined workspace retains its root storage. Embedded PostgreSQL needs a non-root Linux user. Production should use external PostgreSQL and the built server.

## Testnet issuer

Configure the real issuer matching the pinned assets. No key is shipped; missing configuration disables issuance. The faucet serializes the issuer sequence, makes actual classic asset payments, allows one allocation of each configured token per account per 24 hours and enforces a daily global cap. Friendbot native funding is separate. Never configure a personal wallet as the issuer.

## Hosting

Install the frozen lockfile and run `pnpm build`. Put TLS in front and expose `/v1` on the frontend's origin. Preserve the 256 KiB request limit, restrict origins and reject client-selected RPC targets. Set `HOST` for container networking where necessary. `/v1/health` checks database access; `/v1/openapi.json` provides current schemas. SIGTERM waits for active reconciliation and closes database connections.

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
