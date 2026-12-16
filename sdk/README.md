# `@mierkhat/sdk`

Transaction preparation, verification, signing, and recovery for Mierkhat (`sdk/package.json`).

## Release notes guidance for contract epoch changes

When preparing an SDK update or repacking the vendored tarball for `frontend`, call out the following changes explicitly in release notes and pull request descriptions:

1. **Changed epoch**
   - Call out any added, enabled, disabled, or modified `DeploymentBundle` entry in `sdk/deployments/index.json` (including `epoch`, `guard`, `guardWasmHash`, `profileHash`, or `migration` route metadata).
   - Verify registry invariants with `pnpm --filter @mierkhat/sdk check:deployments` and cross-repository pin parity with `python3 scripts/check-compatibility.py`.

2. **Regenerated ABI**
   - Call out any regeneration of `sdk/src/generated/spec.json`, `sdk/src/generated/migration-spec.json`, or `sdk/src/generated/types.ts` via `sdk/scripts/generate-bindings.ts`.
   - Note whether `execute_exit` or `execute_migration` arguments, event payloads, or `ContractTypes` changed. Because `scripts/check-compatibility.py` compares both generated ABI specs inside the packed tarball against `sdk/src/generated/`, a regenerated ABI requires repacking the SDK archive and updating `.vendor/manifest.json` in `frontend`.

3. **New public export**
   - Call out any added, renamed, or removed export in `sdk/src/index.ts` or `sdk/package.json` (`exports`).
   - Distinguish runtime exports from type-only exports (`ContractTypes`).

4. **Behavior change to legacy receipt reads**
   - Call out any change to `decodeReceipt` or `decodeKnownReceipt` (`sdk/src/rpc.ts`) that affects how transactions from prior contract epochs are matched by root contract invocation, decoded from `GuardReceipt` / `MigrationReceipt` events, or resolved from archive fallback.
   - Call out any change to legacy terminal record promotion or storage key handling in `rememberPending` / `rememberObservation` (`sdk/src/recovery.ts`).

## Verification

```sh
pnpm --filter @mierkhat/sdk build
pnpm --filter @mierkhat/sdk typecheck
pnpm --filter @mierkhat/sdk typecheck:scripts
pnpm --filter @mierkhat/sdk test
pnpm --filter @mierkhat/sdk check:deployments
```
