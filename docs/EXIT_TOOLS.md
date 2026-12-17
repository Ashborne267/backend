# Withdrawal planning, migration and condition watches

The SDK exports `withdrawalReadiness`, `planWithdrawal`, `quoteMigration` and the existing prepare/sign/submit/recovery functions. Supported scope is the pinned testnet registry: two strategy-free vaults, six withdrawal profiles and two separate immutable migration profiles. No mainnet signing is enabled.

## API

All quantities are integer strings in their exact token/share units; no floating-point amount arithmetic is used. Account addresses, epochs, movement bounds and positive quantities are validated. `movementBps` defaults to 50 and accepts 1–500. Read-only planning/preflight endpoints have their own rate limits.

| Method and path                  | Request                                                                | Result                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /v1/withdrawals/readiness` | `owner`, `epoch`, optional `movementBps`                               | Full/partial/blocked/setup/empty/unknown, observations and a tested quantity when available |
| `POST /v1/withdrawals/plan`      | Above plus `targetRaw`                                                 | Tested share quantity, quote and receiving-target draft/preflight                           |
| `POST /v1/migrations/quote`      | Above plus `sharesRaw`                                                 | Migration draft, bounded preflight, destination shares, deposits and refunds                |
| `POST /v1/exit/prepare`          | Existing draft format, with migration bounds for migration epochs      | Independently verifiable unsigned review with a saved review ID                             |
| `POST /v1/exit/submit`           | Existing exact signed envelope/review submission                       | Durable admission and hash recovery for either root method                                  |
| `POST /v1/watches`               | Owner/epoch, `kind`, `sharesRaw`, `minimumRaw`, optional `movementBps` | Watch ID and expiry                                                                         |
| `GET /v1/watches/{id}`           | Private capability header                                              | Observation and recent notifications                                                        |
| `POST /v1/watches/{id}/seen`     | `notification` UUID                                                    | Mark notification read                                                                      |
| `POST /v1/watches/{id}/rearm`    | Empty object                                                           | Explicitly request another eligibility notification                                         |
| `POST /v1/watches/{id}/remove`   | Empty object                                                           | Delete watch and cascading notifications                                                    |
| `GET /v1/watches/summary`        | None                                                                   | Read-only aggregate counts by status and last evaluation age (no identifiers or capabilities) |

Every watch request requires `X-Watch-Key`, a client-generated 32-byte random capability encoded as 64 lowercase hexadecimal characters. Never put it in a URL, log or public artifact. The server stores SHA-256 of the capability. Correct IDs with incorrect capabilities receive the same missing result. An address is not an authorization credential. These capabilities grant access to watch data only and cannot move funds.

`GET /v1/openapi.json` includes these routes. Readiness is an observation, not a liquidity reservation. Unknown data must remain unknown. A tested full flow is distinct from a mathematical maximum, future guaranteed execution or a fiat-value guarantee. Receiving-target planning currently uses one selected position.

## Migration policy

`DeploymentBundle.migration` binds destination identity, asset routes and display metadata. Its profile hash encodes the source route and destination configuration. `ExitIntent.migration` supplies conversion inputs, deposit minima and minimum destination shares. The contract invocation encodes a distinct `MigrationIntent` and invokes `execute_migration`; ordinary exits retain `execute_exit` and their original ABI.

Envelope verification still permits exactly one owner root and its exact source-share transfer. Destination deposits and conversions use the guard's own bounded nested authority. Destination identities, changed bounds, extra authorization, domain changes and changed transaction bodies reject before submission. Receipts include a migration object with destination-share, deposit, conversion and refund data. RPC recovery binds the receipt to the actual root invocation and signed intent.

## Durable watches

Migration `004_withdrawal_watches.sql` stores observations and notifications separately from signed transaction payloads. It never stores wallet signatures or standing authorization. Workers claim a due watch using a database lease and `SKIP LOCKED`, then run a real complete preflight. A lease compare-and-set prevents an expired worker from publishing over a successor.

Only an unmet-to-met transition or an explicit rearm creates a new notification. A first successful observation also notifies. Repeated met states do not duplicate; unknown preserves the last known eligibility and does not rearm it. Updates, cycle increments and notification insertion commit in one database transaction. Removal cascades to notifications. Expired watches are pruned.

The minimum scheduling interval is 60 seconds; it is not a delivery SLA. Provider availability, the current 120-second lease and worker capacity affect timing. Seven-day expiry and creation/rate/capacity limits bound retention and work. In-app delivery requires no external recipient or service. Browser permission is handled by the frontend.

## Watch lifecycle transcript

The checked-in implementation (`src/tools.ts`, `src/watches.ts`) does **not** provide dedicated `/pause` or `/resume` endpoints. Instead, notifications stop repeating once a watch becomes `met` until rearmed (`POST /v1/watches/{id}/rearm`), and stopping a watch permanently uses `POST /v1/watches/{id}/remove` (resuming monitoring later requires creating a new watch with `POST /v1/watches`).

Use placeholders for all access values and never log, commit, or share `X-Watch-Key`:

```bash
# 1. Create a watch (expected: 200 OK with {"id":"<WATCH_ID>","expiresAt":"..."})
curl -sS -X POST "<BASE_URL>/v1/watches" \
  -H "Content-Type: application/json" \
  -H "X-Watch-Key: <WATCH_KEY>" \
  -d '{"owner":"<OWNER_ADDRESS>","epoch":"<EPOCH>","kind":"exit","sharesRaw":"10000000","minimumRaw":"9000000","movementBps":50}'

# 2. Read current state and notifications (expected: 200 OK with {"watch":{...},"notifications":[...]})
curl -sS "<BASE_URL>/v1/watches/<WATCH_ID>" \
  -H "X-Watch-Key: <WATCH_KEY>"

# 3. Mark a notification read (expected: 200 OK with {"seen":true})
curl -sS -X POST "<BASE_URL>/v1/watches/<WATCH_ID>/seen" \
  -H "Content-Type: application/json" \
  -H "X-Watch-Key: <WATCH_KEY>" \
  -d '{"notification":"<NOTIFICATION_ID>"}'

# 4. Rearm eligibility notifications after a met state (expected: 200 OK with {"rearmed":true}, or 409 WatchBusy if leased)
curl -sS -X POST "<BASE_URL>/v1/watches/<WATCH_ID>/rearm" \
  -H "Content-Type: application/json" \
  -H "X-Watch-Key: <WATCH_KEY>" \
  -d '{}'

# 5. Stop/remove the watch (expected: 200 OK with {"removed":true})
curl -sS -X POST "<BASE_URL>/v1/watches/<WATCH_ID>/remove" \
  -H "Content-Type: application/json" \
  -H "X-Watch-Key: <WATCH_KEY>" \
  -d '{}'

# 6. Confirm removal (expected: 404 Not Found with {"code":"NotFound","copyKey":"watch.not_found"})
curl -sS "<BASE_URL>/v1/watches/<WATCH_ID>" \
  -H "X-Watch-Key: <WATCH_KEY>"

# 7. Operator aggregate summary (expected: 200 OK with {"total":...,"counts":{...},"expired":...,"lastEvaluationAgeSeconds":...})
curl -sS "<BASE_URL>/v1/watches/summary"
```
### Watch freshness vs. execution guarantees

- **What a last check establishes:** `WatchService.run()` in `src/watches.ts` runs a point-in-time quote and `prepareExit` preflight (`quoteMigration` + `prepareExit` for `kind: "migration"`, or `quoteExit` + `draftForQuote` + `prepareExit` for `kind: "exit"`). A `"met"` `WatchObservation` proves only that at the recorded `ledger` (`preparedLedger`) and `checkedAt` timestamp, simulated output (`estimatedRaw`) met or exceeded `minimumRaw` (`reason: "FullFlowTested"`). An `"unmet"` observation records `BelowMinimum` or `SimulationRejected`; an `"unknown"` observation records a non-simulation error (such as `ReadUnavailable`) without a `ledger` or `estimatedRaw`.
- **When another check is needed:** A watch check is a historical snapshot, not a liquidity reservation or state lock. Pool reserves, account balances, trustlines and contract state can change on any ledger after `observation.ledger`. `WatchService.record()` schedules `next_check_at` 60 seconds later, and when `state === "unknown"`, it preserves the previous `last_eligible` flag instead of rearming or notifying. Callers must not treat a past `"met"` or `"unknown"` observation as current without a newer check (or an explicit `POST /v1/watches/{id}/rearm`, which resets `last_eligible = false` and `next_check_at = now()`), and must run a fresh `POST /v1/exit/prepare` / `prepareExit` before signing.
- **Why a matched watch never authorizes a transaction:** `migrations/004_withdrawal_watches.sql` stores watch parameters, `observation` JSON, `last_eligible`, `cycle` and `capability_hash` (SHA-256 of `X-Watch-Key`), never wallet signatures, signed XDR payloads or standing authorization. `X-Watch-Key` authorizes only watch inspection and management (`read`, `seen`, `rearm`, `remove`). `WatchService.run()` discards the unsigned `Review` after reading `preparedLedger` and the estimated output; executing an exit or migration still requires an explicit wallet signature and `POST /v1/exit/submit`.
- **Verified vs. unverified claims:** `pnpm test:integration` (`test/store.integration.ts`, `"durable private withdrawal watches"`) reproduces lease exclusivity, stale-lease rejection, `"met"` deduplication, `last_eligible` preservation across `"unknown"`, `"unmet"`-to-`"met"` re-notification and capability isolation against PostgreSQL. End-to-end `WatchService.run()` execution against live Stellar testnet RPC is not reproduced in the offline integration suite.
## Test and operate

Run `pnpm test:integration` for the real PostgreSQL capability, concurrency, deduplication, unknown-state, restart-instance, expiry and deletion tests. Existing submission recovery tests remain in the same suite. Run the SDK suite for migration root/intent/auth/budget mutation checks and exact integer handling.

`sdk/scripts/testnet-migration-routes.ts` deploys/verifies the two actual profiles and records hash-based checkpoints. `sdk/scripts/testnet-migration-rollback.ts` deliberately submits one failing testnet migration and compares every non-account footprint value. It uses dedicated ignored testnet credentials, never a personal account. Do not rerun with a new action while its saved hash remains uncertain. Genuine wallet acceptance lives in the frontend helper and contracts evidence. A fresh clone does not include test keys or an initialized extension profile.
