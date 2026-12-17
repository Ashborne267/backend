# HTTP API and SDK

The service uses strict JSON/Zod validation under `/v1`. `/v1/openapi.json` is generated from actual validators. A publication-time [snapshot](openapi.json) is included; the running service remains authoritative.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/openapi.json` | Live OpenAPI 3.1.0 schema generated from validators |
| GET | `/v1/health` | Database readiness |
| GET | `/v1/network` | Current testnet network state |
| GET | `/v1/accounts/{owner}` | Account, share and token balances for an optional `epoch` query |
| GET | `/v1/accounts/{owner}/positions` | Actual positive share balances grouped once per supported vault |
| GET | `/v1/environments` | Enabled deployment bundles |
| GET | `/v1/profiles/{profileHash}` | Pinned profile |
| POST | `/v1/testnet/fund` | Real Friendbot native funding |
| POST | `/v1/testnet/faucet` | Real configured issuer payments |
| POST | `/v1/setup/prepare` | Typed trustline, deposit or restoration preparation |
| POST | `/v1/setup/submit` | Verify and durably accept signed setup bytes |
| GET | `/v1/setup/transactions/{hash}` | Setup observation |
| POST | `/v1/exit/quote` | Share withdrawal and conversion quote |
| POST | `/v1/exit/prepare` | Guard intent and unsigned review |
| POST | `/v1/exit/submit` | Verify and durably accept signed guard bytes |
| GET | `/v1/reviews/{reviewId}` | Stored review |
| GET | `/v1/transactions/{hash}` | Guard transaction observation |
| POST | `/v1/withdrawals/readiness` | Complete withdrawal preflight readiness ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/withdrawals/plan` | Tested share spend for a receiving target ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/migrations/quote` | Bounded partial cross-asset migration simulation ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/watches` | Create a 7-day opt-in condition watch ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| GET | `/v1/watches/{id}` | Read a watch and its notifications ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/watches/{id}/remove` | Delete a watch and cascading notifications ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/watches/{id}/rearm` | Explicitly rearm a condition notification ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |
| POST | `/v1/watches/{id}/seen` | Mark a watch notification as read ([fields](#withdrawal-planning-migration-quote-and-watch-fields)) |

## Verifying setup, exit and migration hashes

Use the tracking endpoint that matches the submitted action:

| Action | Submit path | Tracking path | Expected public evidence |
| --- | --- | --- | --- |
| Setup (`trustlines`, `deposit`, `restore`) | `POST /v1/setup/submit` | `GET /v1/setup/transactions/{hash}` | `Observation` (`state`, `txHash`, `rawStatus`, `ledger`) from `SetupService.status`; encrypted `signed_xdr` is never returned. |
| Guarded exit (`execute_exit`) | `POST /v1/exit/submit` | `GET /v1/transactions/{hash}?environment={environment}` | `Observation` with `state`, `rawStatus` (such as `SUCCESS_AWAITING_RECEIPT` before RPC metadata arrives) and decoded exit `receipt` (`shares`, output amounts, `profileHash`) when available. |
| Migration (`execute_migration`) | `POST /v1/exit/submit` | `GET /v1/transactions/{hash}?environment={environment}` | `Observation` with `state`, `rawStatus` and decoded `receipt.migration` (destination shares, deposits, conversions and refunds) bound to `execute_migration`. |

`GET /v1/transactions/{hash}` requires an `environment` query parameter (`testnet` or `local`, see `src/app.ts`). If `environment=testnet` is queried for a hash recorded in `setup_jobs`, `GET /v1/transactions/{hash}?environment=testnet` delegates to `SetupService.status`. `GET /v1/setup/transactions/{hash}` takes no `environment` query and observes testnet setup transactions directly.

Consult the schema for required query/body fields. Exit submissions bind environment, deployment epoch, signed XDR, claimed hash and optional review ID. Idempotency uses `Idempotency-Key`. Conflicting or unsupported envelopes are rejected, never silently rewritten.

## Withdrawal planning, migration quote and watch fields

All eight tool routes are registered in [src/tools.ts](../src/tools.ts), backed by [sdk/src/planning.ts](../sdk/src/planning.ts) and [src/watches.ts](../src/watches.ts) (see also [exit tools](EXIT_TOOLS.md)).

- **`POST /v1/withdrawals/readiness`**
  - Request ([`common`](../src/tools.ts#L15-L21)): `owner`, `epoch`, optional `movementBps` (integer `1..500`, default `50`).
  - Response ([`WithdrawalReadiness`](../sdk/src/planning.ts#L59-L74)): `owner`, `epoch`, `status` (`"full" | "partial" | "blocked" | "setup" | "empty" | "unknown"`), `observedLedger`, `observedAt`, `checkedAt`, `reason`, `testedCandidates`, and optional `holdingsRaw`, `testedSharesRaw`, `estimatedReceiveRaw`, `minimumReceiveRaw`, `feeMaximumStroops`, `quote`.
- **`POST /v1/withdrawals/plan`**
  - Request ([`src/tools.ts`](../src/tools.ts#L144-L154)): `owner`, `epoch`, `targetRaw` (positive integer string), optional `movementBps`.
  - Response ([`WithdrawalPlan`](../sdk/src/planning.ts#L146-L153)): `quote`, `draft`, `review`, `targetRaw`, `testedCandidates`, `holdingsRaw`.
- **`POST /v1/migrations/quote`**
  - Request ([`src/tools.ts`](../src/tools.ts#L156-L166)): `owner`, `epoch`, `sharesRaw` (positive integer string), optional `movementBps`.
  - Response ([`MigrationQuote`](../sdk/src/planning.ts#L224-L232)): `draft`, `review`, `settlementRaw`, `destinationSharesRaw`, `depositedRaw`, `refundAssets`, `refundsRaw`.
- **`POST /v1/watches`**
  - Header ([`capability`](../src/tools.ts#L22)): `X-Watch-Key` (64 lowercase hex characters).
  - Request ([`src/tools.ts`](../src/tools.ts#L168-L183)): `owner`, `epoch`, `kind` (`"exit" | "migration"`), `sharesRaw`, `minimumRaw`, optional `movementBps`.
  - Response ([`WatchService.create`](../src/watches.ts#L36-L71)): `id` (UUID), `expiresAt`.
- **`GET /v1/watches/{id}`**
  - Path & header ([`src/tools.ts`](../src/tools.ts#L184-L194)): `id` (UUID), `X-Watch-Key`.
  - Response ([`WatchService.read`](../src/watches.ts#L72-L88)): `watch` (`id`, `owner`, `epoch`, `kind`, `shares_raw`, `minimum_raw`, `movement_bps`, `created_at`, `expires_at`, `observation`) and `notifications` (`id`, `observation`, `created_at`, `seen_at`); `404` `{ code: "NotFound", copyKey: "watch.not_found" }` when missing, expired, or wrong capability.
- **`POST /v1/watches/{id}/remove`**
  - Path & header: `id` (UUID), `X-Watch-Key`.
  - Response ([`src/tools.ts`](../src/tools.ts#L195-L199)): `{ removed: true }`; `404` `{ code: "NotFound" }` when missing or wrong capability.
- **`POST /v1/watches/{id}/rearm`**
  - Path & header: `id` (UUID), `X-Watch-Key`.
  - Response ([`src/tools.ts`](../src/tools.ts#L200-L204)): `{ rearmed: true }`; `409` `{ code: "WatchBusy", copyKey: "watch.busy" }` when missing or currently leased.
- **`POST /v1/watches/{id}/seen`**
  - Path & header: `id` (UUID), `X-Watch-Key`.
  - Request ([`src/tools.ts`](../src/tools.ts#L205-L210)): `notification` (UUID).
  - Response: `{ seen: true }`; `404` `{ code: "NotFound" }` when missing or wrong capability.

## Vault and output selection

A position is a live share balance in one configured vault. Multiple deposits and multiple output profiles do not create duplicate positions. `GET /v1/accounts/{owner}/positions` returns `owner`, `ledger` and `positions`; each position contains `vault`, `vaultName`, `shareDecimals`, `sharesRaw` and the available `routeEpochs`. A failed balance read fails the request rather than returning an invented zero. This discovers holdings across the supported registry, not arbitrary Stellar contracts.

Accounts accept an optional `epoch` query. Quote and setup preparation accept an optional `epoch` body field; omission retains the original default route for existing clients. Unknown/disabled routes fail before provider access. Exit preparation/submission already bind the epoch and exact profile in the intent. Setup verification selects the registered bundle by the review's epoch, rather than the first network bundle.

The faucet accepts an optional `epoch`, grants that route's supported tokens, and tracks the actual asset IDs issued per account over twenty-four hours. Changing routes cannot grant the same token again. Older whole-token grants remain recognized. Public grant metadata contains asset IDs; exact payment bytes remain encrypted.

For a tracked exit, receipt decoding uses its stored epoch. For an untracked hash or direct browser fallback, `decodeKnownReceipt` selects a trusted bundle by the actual guard invocation and independently verifies the receipt. The interface resolves token metadata from that verified receipt's profile hash.

## Amounts and SDK

Raw quantities are integer strings, not floating-point JSON numbers. Token metadata controls display conversion; shares, assets, settlement and fee stroops are distinct units. A quote estimate is not the signed minimum. Intent hash, transaction hash and signed-envelope digest serve different purposes; see [architecture](ARCHITECTURE.md). `parseAmount` enforces strictly positive values for signing flows, while `parseDisplayAmount` allows zero for read-only display conversion.

`sdk/src/index.ts` exports amount conversion, generated ABI types, deployment validation, network/account reads, quotes, preparation, independent review/signature verification, signing, submission, receipt decoding and recovery. `ExitController` invalidates stale reviews and wallet prompts when identity/epoch changes.

Build with `pnpm --filter @mierkhat/sdk build`. Pack with `pnpm --filter @mierkhat/sdk pack --pack-destination <destination>`, record checksum/source commit and update both frontend/embed archive references together. Packing does not publish to npm.

A recent known-guard success reported by Horizon while RPC still lacks return metadata is exposed as `pending` with `rawStatus: SUCCESS_AWAITING_RECEIPT`. This represents receipt verification in progress; workers do not resend bytes already confirmed there. Historical confirmation without return metadata remains a confirmation without invented receipt amounts. A tracked, receipt-less terminal success can later gain an independently verified receipt through a single compare-and-set enrichment; its confirmed state cannot be downgraded or an existing receipt replaced.
