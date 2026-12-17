# Cross-repository acceptance

The build, types and provider/SDK/PostgreSQL suites run independently. Live acceptance additionally needs sibling clones named `frontend`, `backend` and `contracts`; retained acceptance harnesses resolve those names from the parent directory.

Run the actual API and frontend. The testnet issuer is a protected prerequisite, not part of source. No historical keys or retry payloads are shipped.

- `sdk/scripts/testnet-fixture.ts` builds/deploys a dedicated fixture using sibling WASM. Public evidence goes into `contracts/evidence/`; private keys/retries remain in parent `.tooling/testnet/`.
- `sdk/scripts/testnet-journey.ts` needs that fixture issuer and a dedicated test account. It verifies real funding, trustlines, issuance, deposit, exit and balance invariants.
- `scripts/testnet-crash.ts` needs the journey test account. It runs its own PostgreSQL/API, kills the accepted-before-send process and verifies the original hash after restart.
- `sdk/scripts/check-testnet-resources.ts` and `check-testnet-archive.ts` save actual network observations to sibling contract evidence.

These are acceptance tools, not startup steps. They submit real testnet transactions; they do not silently use personal wallet funds. Saved public evidence can be inspected without regenerating accounts.

Regenerate bindings from the CLI-built WASM from the backend root:

```sh
pnpm --filter @mierkhat/sdk exec tsx scripts/generate-bindings.ts "$PWD/../contracts/target/wasm32v1-none/release/mierkhat_guard.wasm"
```

Use an absolute path. Generated types/spec are committed, so ordinary SDK/app consumers do not need Rust or Stellar CLI. See [contracts evidence](https://github.com/Mierkhat/contracts/blob/main/docs/EVIDENCE.md) and its release status for exact observations and remaining gates.

## Updating generated bindings and interpreting tracked receipts

Before decoding or reconciling a previously tracked receipt after updating generated bindings, verify three invariants against the checked-in SDK:

1. **Package version and compiled output**: Check `@mierkhat/sdk` in `sdk/package.json` (currently `0.1.0`, referenced as `"workspace:^0.1.0"` in `package.json`) and rebuild `sdk/dist/` whenever `sdk/src/generated/` changes:
   ```sh
   pnpm --filter @mierkhat/sdk build
   ```
   Package exports in `sdk/package.json` resolve to `./dist/index.js` and `./dist/index.d.ts`, so running tests or consumers without rebuilding reads stale artifacts.
2. **Deployment epoch**: Each record in `sdk/deployments/index.json` is uniquely keyed by `environment` and `epoch` (`sdk/scripts/check-deployments.ts`) and binds `guard`, `guardWasmHash`, `profileHash`, and optional `migration` (`sdk/src/model.ts`). Client recovery entries (`RecoveryRecord` in `sdk/src/recovery.ts`) retain `environment`, `epoch`, `hash`, and `intentHash`, and `verifyReview` (`sdk/src/policy.ts`) rejects epoch mismatches with `DraftDomain`. Keep historical epochs in `sdk/deployments/index.json` with `enabled: false` so `validateBundle(bundle, "read")` and `decodeKnownReceipt` (`sdk/src/rpc.ts`) can still match the on-chain `guard` contract address and select `execute_exit` vs `execute_migration` (`decodeContractReceipt`).
3. **Spec provenance**: `sdk/src/codec.ts` loads `sdk/src/generated/spec.json` (`spec`, exit domain) and `sdk/src/generated/migration-spec.json` (`migrationSpec`, migration domain). `sdk/scripts/generate-bindings.ts` regenerates `spec.json` and `types.ts` from `mierkhat_guard.wasm` using `contract.Spec.fromWasm` and `stellar contract bindings typescript` (`migration-spec.json` is committed separately). Committed ABI fixtures (`sdk/fixtures/host.json` and `sdk/fixtures/testnet-auth.json`) record `source` metadata (`tool`, `abiDomain`, `spec`).

Reproducible local verification (verified in this repository without live credentials or a sibling `contracts` checkout):

```sh
pnpm --filter @mierkhat/sdk check:deployments
pnpm --filter @mierkhat/sdk test
```

`sdk/src/codec.test.ts` and `sdk/src/security.test.ts` verify byte-for-byte XDR regeneration for `RouteProfile`, `ExitIntent`, `ExitReceipt`, and migration-domain values against the committed fixtures. Re-running `sdk/scripts/generate-bindings.ts` against a freshly compiled WASM binary requires a sibling `contracts` build and `stellar` CLI and has not been reproduced in this standalone backend check.

## Response loss, concurrent providers and process recovery

From the backend root, run `pnpm exec tsx scripts/testnet-recovery-matrix.ts` after the dedicated journey account has been funded and received real test tokens. The runner reuses its actual shares or makes a real deposit when needed. It starts temporary PostgreSQL and separate API processes, submits genuine guarded transactions and checks ledger balances and receipts. Fault relays forward real RPC/HTTP traffic and deliberately drop selected responses; they never fabricate chain results. Only the runner's own API processes are killed. OpenSSL is required for the temporary HTTPS relay certificate.

The corpus covers HTTP response loss after durable admission, simultaneous admission/provider sends and two worker processes, RPC response loss after actual acceptance, and SIGKILL after acceptance before observation. It records exact signed-envelope digests without recording signed bytes. The public in-flight checkpoint lives in the sibling parent `.tooling/testnet/recovery-matrix-public.json`; successful public evidence is written into `contracts/evidence/testnet-recovery-matrix.json`.

The independently operated SDF and Tatum endpoints both acknowledged the same transaction as PENDING in the recorded run. Tatum's unauthenticated endpoint allows only five requests per minute, so it is used sparingly and the runner leaves real rate windows between fallback cases. It is not added as an unrestricted default production provider. These four boundaries are verified, not a claim that all possible fault interleavings have been exhausted.

## Actual archival readiness

With a sibling contracts checkout, run `pnpm --filter @mierkhat/sdk check:restoration` to inspect all fixed contract-instance and code entries on the real network. The public report distinguishes live entries from missing entries requiring archive verification and records the earliest actual expiry ledger. It never treats a missing RPC entry alone as proof of archival.

Once entries actually expire, `pnpm --filter @mierkhat/sdk check:restoration -- --restore` uses the dedicated test account and normal preparation/signature policy for a separate RestoreFootprint transaction. It records the public hash before submission, requires the missing entries to become live, and re-verifies the immutable deployment. Live entries do not satisfy archived-state acceptance. Public testnet TTL cannot be shortened; cold/restored resource measurement must follow a genuine transition.

## Non-browser SDK initialization and read-only queries

Node and CLI consumers can load a pinned testnet bundle and query account state directly through `@mierkhat/sdk` without `WalletAdapter`, browser `Storage`, or any frontend dependency.

```ts
import { readFile } from "node:fs/promises";
import {
  TESTNET_READER,
  accountState,
  bundleSchema,
  loadDeployment,
  rpc,
  validateBundle,
  type DeploymentBundle,
} from "@mierkhat/sdk";

const raw = await readFile(
  new URL("./sdk/deployments/index.json", import.meta.url),
  "utf8",
);
const bundles = bundleSchema.array().parse(JSON.parse(raw));
const candidate = bundles.find(
  (entry) => entry.environment === "testnet" && entry.enabled && !entry.migration,
);
if (!candidate) throw new Error("No enabled non-migration testnet bundle found");

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const bundle: DeploymentBundle = await loadDeployment(
  validateBundle(candidate),
  server,
  TESTNET_READER,
);

const state = await accountState(bundle, server, TESTNET_READER);
console.log({
  epoch: bundle.epoch,
  owner: state.owner,
  funded: state.funded,
  ledger: state.ledger,
  sharesRaw: state.sharesRaw,
  tokens: state.tokens,
});
```

- `validateBundle` and `loadDeployment` ([`sdk/src/policy.ts`](../sdk/src/policy.ts), [`sdk/src/rpc.ts`](../sdk/src/rpc.ts)) verify the bundle schema, network passphrase, pinned contract WASM hashes, token metadata, on-chain profile hash, and `TESTNET_READER` account thresholds.
- `accountState` ([`sdk/src/live.ts`](../sdk/src/live.ts)) queries Horizon (`https://horizon-testnet.stellar.org`) and Soroban contract `balance` views read-only; unfunded accounts return `{ owner, funded: false, tokens: [], ledger }`.
- Reproducible offline verification: [`sdk/src/rpc.test.ts`](../sdk/src/rpc.test.ts) (`pnpm --filter @mierkhat/sdk test`) exercises `bundleSchema`, `validateBundle`, `loadDeployment`, and `accountState` against the checked-in [`sdk/deployments/index.json`](../sdk/deployments/index.json) bundle using mocked `rpc.Server` and `Horizon.Server` responses. Live calls against `https://soroban-testnet.stellar.org` and `https://horizon-testnet.stellar.org` require outbound network access and are not executed by the offline unit suite.

## Storage adapter behavior in private or restricted browser sessions

Client-side recovery helpers in [`sdk/src/recovery.ts`](../sdk/src/recovery.ts) (`rememberPending`, `rememberObservation`, `readPendingRecords`) and [`sdk/src/controller.ts`](../sdk/src/controller.ts) (`persistPending`) accept any `RecoveryStorage` / `Pick<Storage, ...>` adapter and never throw when browser storage is blocked, full, or silently discarding writes.

```ts
import {
  readPendingRecords,
  rememberPending,
  type PendingPointer,
  type RecoveryStorage,
} from "@mierkhat/sdk";

function recordAttempt(pointer: PendingPointer, storage: RecoveryStorage) {
  const saved = rememberPending(pointer, storage);
  if (!saved) {
    // Persistence is unavailable (e.g., SecurityError, QuotaExceededError, or silent no-op).
    // Keep the pointer in memory and show the public transaction hash without claiming it was saved.
    return {
      saved: false as const,
      publicHash: pointer.hash,
      message: `Browser storage is unavailable. Track this transaction using its public hash: ${pointer.hash}`,
    };
  }
  return { saved: true as const, publicHash: pointer.hash };
}
```

- `rememberPending` validates the pointer with `recoveryRecordSchema` (rejecting extra fields such as `signedXdr`), writes JSON to `mierkhat.pending.<environment>.<hash>` (or `mierkhat.terminal.<environment>.<hash>` for terminal records), and confirms read-back (`storage.getItem(key) === json`). If `setItem` or `getItem` throws or read-back does not match, it returns `false`.
- `rememberObservation` returns `false` if `pointer.hash !== observation.hash` or if `rememberPending` fails.
- `readPendingRecords` catches storage exceptions (`length`, `key`, `getItem`) and returns `[]` so in-memory tracking can continue without crashing.
- Reproducible offline verification: [`sdk/src/recovery.test.ts`](../sdk/src/recovery.test.ts) (`pnpm --filter @mierkhat/sdk test`) verifies `rememberPending` and `rememberObservation` returning `false` when storage throws or silently no-ops, and verifies `readPendingRecords` returning `[]` when `length`/`key`/`getItem` throw. Live browser private-browsing UI rendering is not reproduced in the Node unit suite.
