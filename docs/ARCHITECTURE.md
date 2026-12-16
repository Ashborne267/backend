# Architecture

The frontend owns wallet interaction; the SDK independently verifies what is signed. The API prepares supported actions and persists submissions. PostgreSQL holds durable attempts, encrypted payloads, leases and observations. Workers reconcile attempts against fixed RPC targets. The immutable guard enforces signed withdrawal conditions.

## Guarded withdrawal

1. Read the pinned deployment, owner and fresh ledger state.
2. Quote exact shares and conversions. The user selects a minimum; the quote does not promise a result.
3. Build/simulate the intent and return an unsigned review containing exact bounds, fees, authorization and envelope digest.
4. The client verifies the review and wallet identity before signing.
5. The API verifies exact signed bytes and commits an attempt before a worker sends it. Duplicate admission resolves to the supported existing attempt.
6. Workers observe the public hash and save terminal evidence. Clients verify committed guard metadata before displaying a Mierkhat receipt.

Setup has separate typed policies for trustlines, deposits and a single restoration operation. It cannot be mixed into an exit. Unsupported roots, sources, signatures, bounds and nested transfers are rejected.

## Quote, review and receipt identity

The diagram below traces `epoch`, `intentHash`, `envelopeDigest` / `signedEnvelopeDigest`, and `txHash` from preparation through reconciliation, marking which values are safe to display vs kept internal.

```mermaid
flowchart LR
  Q["1. Quote<br/>POST /v1/exit/quote<br/>epoch (safe)"]
  P["2. Prepare & Review<br/>POST /v1/exit/prepare<br/>epoch, intentHash, unsigned envelopeDigest (safe)"]
  S["3. Sign & Submit<br/>POST /v1/exit/submit<br/>epoch, intentHash, txHash, signedEnvelopeDigest (safe)<br/>signedXdr & idempotencyKey (internal only)"]
  D["4. Durable Store<br/>reviews + attempts + signed_payloads<br/>keyed by (environment, tx_hash)"]
  R["5. Reconcile & Receipt<br/>GET /v1/transactions/:hash<br/>txHash, intentHash, ExitReceipt (safe)"]

  Q -->|"user picks bounds"| P
  P -->|"verifyReview + wallet sign"| S
  S -->|"verifySigned + sealed bytes"| D
  D -->|"decodeReceipt + CAS update"| R
```

| Identifier | Computed / Verified At | Safe to Display | Purpose |
| --- | --- | --- | --- |
| `epoch` | Quote (`src/app.ts`), Prepare (`src/app.ts`), Submit (`src/app.ts`), Bundle lookup | Yes | Selects the pinned `DeploymentBundle` and `profileHash` in `sdk/deployments/index.json`. |
| `intentHash` | `prepareExit` (`sdk/src/rpc.ts`), `intentHash()` (`sdk/src/codec.ts`), Submit (`src/app.ts`), `decodeKnownReceipt` (`sdk/src/rpc.ts`), `Store.update` (`src/store.ts`) | Yes | SHA-256 of canonical `ExitIntent` ScVal; binds contract arguments and replay domain from review to receipt. |
| `envelopeDigest` (unsigned) | `prepareExit` (`sdk/src/rpc.ts`), `verifyReview` (`sdk/src/policy.ts`), Submit (`src/app.ts`) | Yes | SHA-256 of the unsigned transaction envelope XDR; ensures the signed transaction matches the reviewed body. |
| `signedEnvelopeDigest` | `verifySigned` (`sdk/src/policy.ts`), `Store.record` (`src/store.ts`) | Yes (diagnostics) | SHA-256 of the signed transaction envelope XDR; detects idempotency conflicts without exposing raw `signedXdr`. |
| `txHash` | `verifySigned` (`sdk/src/policy.ts`), Submit (`src/app.ts`), `decodeKnownReceipt` (`sdk/src/rpc.ts`), `archivedObservation` (`sdk/src/rpc.ts`) | Yes | Stellar transaction body hash (excluding signatures); primary lookup key for RPC, Horizon, and `/v1/transactions/:hash`. |
| `signedXdr` / `encrypted` payload & `idempotencyKey` | Sealed at `Store.record`, unsealed only in `reconcileOne`, deleted on terminal state (`src/store.ts`) | **No** | Contains wallet signatures / caller idempotency token; never returned by status or receipt endpoints. |

## Provider fallback vs. application retry

Provider fallback (`src/providers.ts`) and application-level retry/reconciliation (`src/worker.ts`, `src/jobs.ts`, `src/server.ts`, `sdk/src/rpc.ts`) are separate layers with distinct timers and responsibilities.

### Timer ownership

| Component | Timer / Interval | Purpose |
| --- | --- | --- |
| `Providers.run` (`src/providers.ts`) | `10s` RPC request timeout; `60s` ledger staleness threshold; `30s` circuit-breaker cooldown after `5` retryable failures | Fails over across configured RPC URLs on transient/stale errors; uses a single half-open probe after cooldown. Deterministic `MierkhatError` (`!retryable`) does not fail over. |
| Local server (`src/server.ts`) | `1s` job poll (`jobs.runOnce()`); `60s` prune interval (`store.prune()`, `watches.prune()`) | Drives local background reconciliation and cleanup when `VERCEL !== "1"`. |
| Hosted job runner (`src/jobs.ts`) | `15s` delay between up to `4` rounds in `runWindow()` | Invoked by `GET`/`POST /v1/internal/run` (authenticated via `CRON_SECRET`) to process multiple reconciliation rounds within one cron invocation. |
| Worker & store (`src/worker.ts`, `src/store.ts`) | `30s` DB lease (`worker_leases.lease_until`); `10s` lease heartbeat (`setInterval`); `15s` `next_check_at` backoff on unresolved updates | Prevents concurrent workers from reconciling the same attempt; terminal compare-and-set prevents late writes from overwriting `succeeded` or `failed`. |
| Setup & watches (`src/setup.ts`, `src/watches.ts`) | Setup: `4s` (`< 1h`) then `5m` `next_check_at`; Watches: `120s` lease, `60s` `next_check_at` | Bounds polling cadence for setup jobs and withdrawal watches. |
| SDK `watchExit` (`sdk/src/rpc.ts`) | `1s -> 2s -> 4s` backoff (first 16 polls), then `15s` until terminal or `AbortSignal` | Client-side polling loop over `GET /v1/transactions/:hash`; never triggers a transaction submission. |
| HTTP & DB bounds (`src/app.ts`, `src/server.ts`, `sdk/src/rpc.ts`) | `15s` Fastify `requestTimeout`; `5s` PG connect / `10s` statement timeout; `8s` Horizon archive timeout; `10s` `/v1/network` cache | Bounds per-request latency across API, PostgreSQL, and Horizon fallback. |

### Pending receipt discovery vs. repeat submission

- **Pending receipt discovery (read-only)**: `GET /v1/transactions/:hash` (`src/app.ts`) and the first step of `reconcileOne` (`src/worker.ts`) call `decodeReceipt` / `decodeKnownReceipt` (`sdk/src/rpc.ts`), which queries `server.getTransaction(hash)`. If RPC returns `NOT_FOUND`, `decodeKnownReceipt` falls back to Horizon (`archivedObservation`, testnet only) to confirm historical inclusion without inventing a guard receipt. Discovery never sends or re-signs a transaction.
- **Repeat submission (worker-only exact resend)**: Only `reconcileOne` (`src/worker.ts`) may resend, and only when `decodeReceipt` returns neither `succeeded`, `failed`, nor `SUCCESS_AWAITING_RECEIPT`. If `signed_payloads` still holds sealed bytes and `bundle.enabled && bundle.reviewed`, the worker unseals the exact signed `Transaction`, verifies against `server.getLatestLedger()` that `timeBounds.maxTime >= closeTime` and `ledgerBounds.maxLedger > sequence`, and calls `server.sendTransaction(tx)` with the **exact same signed bytes** (never requesting a new signature). Expired attempts are not resent and remain `unknown`.

## Identity and recovery

The intent hash identifies contract arguments and the replay domain. The Stellar transaction hash identifies a transaction for network lookup, not its signatures. The signed envelope digest identifies exact retry bytes. Retries preserve these bytes instead of requesting another signature for an uncertain action.

Migrations use an advisory lock. Admission commits encrypted bytes before sends. Leases coordinate workers and terminal compare-and-set prevents late writes from downgrading a known result. Idempotency/envelope conflicts are explicit errors.

Timeout or NOT_FOUND remains unresolved. Horizon can recover historical transactions outside RPC retention but does not return contract metadata; generic success is not fabricated into a guard receipt. Deployment/code/asset/profile pins and network epochs remain trusted boundaries. The optional dedicated testnet issuer is unrelated to user signing.
