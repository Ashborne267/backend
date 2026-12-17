import {
  Account,
  Networks,
  Address,
  Contract,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { MierkhatError } from "./amount.js";
import {
  assert,
  authDigest,
  decodeEnvelope,
  validateBundle,
  validateIntent,
  verifyEnvelopePolicy,
  verifyReview,
  verifySigned,
} from "./policy.js";
import {
  digest,
  hex,
  intentHash,
  intentScVal,
  jsonSafe,
  profileHash,
  spec,
  migrationSpec,
  rootMethod,
  decodeIntent,
} from "./codec.js";
import {
  type DeploymentBundle,
  type ExitIntent,
  type ExitDraft,
  type Ledger,
  type Observation,
  type Receipt,
  type Review,
  type SignedAttempt,
} from "./model.js";
export { rpc } from "@stellar/stellar-sdk";
export interface RpcDiagnostic {
  operation: string;
  durationMs: number;
  ledger?: number;
  environment?: DeploymentBundle["environment"];
  epoch?: string;
  provider?: string;
  ok: boolean;
  error?: string;
}
export type RpcDiagnosticCallback = (event: RpcDiagnostic) => void;
function normalizeDurationMs(startedAt: number): number {
  const elapsed = performance.now() - startedAt;
  return Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : 0;
}
function normalizeLedger(ledger: unknown): number | undefined {
  return typeof ledger === "number" &&
    Number.isSafeInteger(ledger) &&
    ledger > 0
    ? ledger
    : undefined;
}
function emitDiagnostic(
  onDiagnostic: RpcDiagnosticCallback | undefined,
  event: RpcDiagnostic,
): void {
  if (!onDiagnostic) return;
  try {
    onDiagnostic({
      ...event,
      durationMs:
        Number.isFinite(event.durationMs) && event.durationMs >= 0
          ? Math.round(event.durationMs)
          : 0,
      ledger: normalizeLedger(event.ledger),
    });
  } catch {
    /* Diagnostics must never disrupt SDK read or submission paths. */
  }
}
export async function latestLedger(
  server: rpc.Server,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Ledger> {
  const startedAt = performance.now();
  try {
    const l = await server.getLatestLedger();
    emitDiagnostic(onDiagnostic, {
      operation: "latestLedger",
      durationMs: normalizeDurationMs(startedAt),
      ledger: l.sequence,
      ok: true,
    });
    return { sequence: l.sequence, timestamp: l.closeTime };
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "latestLedger",
      durationMs: normalizeDurationMs(startedAt),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
export async function reviewLedger(
  server: rpc.Server,
  owner: string,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Ledger & { sourceSequence: string }> {
  const startedAt = performance.now();
  try {
    const [ledger, account] = await Promise.all([
      latestLedger(server),
      server.getAccount(owner),
    ]);
    emitDiagnostic(onDiagnostic, {
      operation: "reviewLedger",
      durationMs: normalizeDurationMs(startedAt),
      ledger: ledger.sequence,
      ok: true,
    });
    return { ...ledger, sourceSequence: account.sequenceNumber() };
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "reviewLedger",
      durationMs: normalizeDurationMs(startedAt),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
export async function readContract(
  server: rpc.Server,
  b: DeploymentBundle,
  owner: string,
  contract: string,
  method: string,
  args: xdr.ScVal[] = [],
  source?: Account,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<xdr.ScVal> {
  const startedAt = performance.now();
  let selectedLedger: number | undefined;
  try {
    const account = source
      ? new Account(owner, source.sequenceNumber())
      : await server.getAccount(owner);
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: b.networkPassphrase,
    })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(30)
      .build();
    let sim: Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;
    for (let attempt = 0; ; attempt++) {
      try {
        sim = await server.simulateTransaction(tx);
        break;
      } catch (e) {
        if (attempt >= 1) throw e;
      }
    }
    selectedLedger = "latestLedger" in sim ? normalizeLedger(sim.latestLedger) : undefined;
    if (
      !rpc.Api.isSimulationSuccess(sim) ||
      rpc.Api.isSimulationRestore(sim) ||
      !sim.result
    ) {
      const error = new MierkhatError(
        "ReadUnavailable",
        "service.unavailable",
        true,
      );
      Object.assign(error, {
        method,
        cause: "error" in sim ? sim.error : "No readable simulation result",
      });
      throw error;
    }
    emitDiagnostic(onDiagnostic, {
      operation: "readContract",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b.environment,
      epoch: b.epoch,
      ok: true,
    });
    return sim.result.retval;
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "readContract",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b.environment,
      epoch: b.epoch,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
const inflightDeployments = new WeakMap<
  rpc.Server,
  Map<string, Promise<DeploymentBundle>>
>();
const deploymentLedgers = new WeakMap<Promise<DeploymentBundle>, number>();
export function loadDeployment(
  value: DeploymentBundle,
  server: rpc.Server,
  owner: string,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<DeploymentBundle> {
  const startedAt = performance.now();
  let b: DeploymentBundle;
  try {
    b = validateBundle(value);
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "loadDeployment",
      durationMs: normalizeDurationMs(startedAt),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    return Promise.reject(error);
  }
  let serverInflight = inflightDeployments.get(server);
  if (!serverInflight) {
    serverInflight = new Map();
    inflightDeployments.set(server, serverInflight);
  }
  const key = [
    b.environment,
    b.epoch,
    b.guard,
    b.guardWasmHash,
    b.profileHash,
    owner,
    b.migration?.destination.address ?? "",
  ].join(":");
  let shared = serverInflight.get(key);
  if (!shared) {
    let promiseRef: Promise<DeploymentBundle>;
    promiseRef = verifyDeployment(b, server, owner, (ledger) => {
      const normalized = normalizeLedger(ledger);
      if (normalized !== undefined) deploymentLedgers.set(promiseRef, normalized);
    }).finally(() => {
      if (serverInflight.get(key) === promiseRef) {
        serverInflight.delete(key);
      }
    });
    shared = promiseRef;
    serverInflight.set(key, shared);
  }
  if (onDiagnostic) {
    void shared.then(
      () => {
        emitDiagnostic(onDiagnostic, {
          operation: "loadDeployment",
          durationMs: normalizeDurationMs(startedAt),
          ledger: deploymentLedgers.get(shared),
          environment: b.environment,
          epoch: b.epoch,
          ok: true,
        });
      },
      (error: unknown) => {
        emitDiagnostic(onDiagnostic, {
          operation: "loadDeployment",
          durationMs: normalizeDurationMs(startedAt),
          ledger: deploymentLedgers.get(shared),
          environment: b.environment,
          epoch: b.epoch,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }
  return shared;
}
async function verifyDeployment(
  b: DeploymentBundle,
  server: rpc.Server,
  owner: string,
  onLedger: (ledger: number | undefined) => void,
): Promise<DeploymentBundle> {
  const onRead: RpcDiagnosticCallback = (event) => {
    if (event.ledger !== undefined) onLedger(event.ledger);
  };
  const net = await server.getNetwork();
  assert(net.passphrase === b.networkPassphrase, "RpcNetwork", "network.wrong");
  const pins = [
    { address: b.guard, wasm_hash: b.guardWasmHash },
    b.profile.vault,
    b.profile.router,
    b.profile.factory,
    ...b.profile.assets.flatMap((a) => (a.pair ? [a.pair] : [])),
    ...(b.migration
      ? [
          b.migration.destination,
          ...b.migration.destination_assets.flatMap((a) =>
            a.pair ? [a.pair] : [],
          ),
        ]
      : []),
  ];
  const contracts = [
    ...pins.map((p) => p.address),
    ...b.tokens.map((t) => t.address),
  ];
  const keys = contracts.map((address) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(address).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
  );
  const entries = await server.getLedgerEntries(...keys);
  if ("latestLedger" in entries) onLedger(normalizeLedger(entries.latestLedger));
  for (let n = 0; n < keys.length; n++) {
    const entry = entries.entries.find(
      (e) => e.key.toXDR("base64") === keys[n]!.toXDR("base64"),
    )?.val;
    assert(
      entry?.type === "contractData" &&
        entry.contractData.val.type === "scvContractInstance",
      "MissingDependency",
    );
    const executable = entry.contractData.val.instance.executable;
    if (n < pins.length)
      assert(
        executable.type === "contractExecutableWasm" &&
          executable.wasmHash.toString() === pins[n]!.wasm_hash,
        "CodeChanged",
      );
    else
      assert(
        executable.type === "contractExecutableStellarAsset",
        "UnsupportedAsset",
      );
  }
  const source = await server.getAccount(owner);
  await Promise.all(
    b.tokens.map(async (token) => {
      const [decimals, symbol] = await Promise.all(
        ["decimals", "symbol"].map((method) =>
          readContract(server, b, owner, token.address, method, [], source, onRead),
        ),
      );
      assert(
        scValToNative(decimals!) === token.decimals &&
          scValToNative(symbol!) === token.symbol,
        "MetadataChanged",
      );
    }),
  );
  const [onchainProfile, shareDecimals] = await Promise.all([
    readContract(server, b, owner, b.guard, "profile", [], source, onRead),
    readContract(
      server,
      b,
      owner,
      b.profile.vault.address,
      "decimals",
      [],
      source,
      onRead,
    ),
  ]);
  assert(digest(onchainProfile.toXDR()) === b.profileHash, "ProfileChanged");
  assert(scValToNative(shareDecimals) === b.shareDecimals, "ShareDecimals");
  if (b.migration) {
    const destinationDecimals = await readContract(
      server,
      b,
      owner,
      b.migration.destination.address,
      "decimals",
      [],
      source,
      onRead,
    );
    assert(
      scValToNative(destinationDecimals) === b.migration.destinationShareDecimals,
      "DestinationShareDecimals",
    );
  }
  const account = await server.getAccountEntry(owner);
  const thresholds = account.thresholds.toBytes();
  assert(
    account.signers.length === 0 &&
      thresholds[0] === 1 &&
      thresholds.slice(1).every((t) => t <= 1),
    "UnsupportedAccount",
    "failure.authority",
  );
  return b;
}
export async function shareBalance(
  b: DeploymentBundle,
  server: rpc.Server,
  owner: string,
): Promise<string> {
  return String(
    scValToNative(
      await readContract(server, b, owner, b.profile.vault.address, "balance", [
        Address.fromString(owner).toScVal(),
      ]),
    ),
  );
}
export function createExitDraft(input: {
  environment: ExitDraft["environment"];
  epoch: string;
  intent: Omit<ExitIntent, "intent_id"> & { intent_id?: string };
}): ExitDraft {
  return {
    ...input,
    intent: {
      ...input.intent,
      intent_id: input.intent.intent_id ?? newIntentId(),
    },
    revision: 1,
  };
}
export function newIntentId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}
export async function prepareExit(
  draft: ExitDraft,
  bundle: DeploymentBundle,
  server: rpc.Server,
  deploymentAlreadyChecked = false,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Review> {
  const startedAt = performance.now();
  let selectedLedger: number | undefined;
  try {
    const b = deploymentAlreadyChecked
      ? validateBundle(bundle)
      : await loadDeployment(bundle, server, draft.intent.owner, onDiagnostic);
    const ledger = await latestLedger(server, onDiagnostic);
    selectedLedger = ledger.sequence;
    validateIntent(draft, b, ledger);
    const account = await server.getAccount(draft.intent.owner);
    const maxTime = BigInt(draft.intent.valid_before_time) - 1n;
    assert(maxTime <= BigInt(Number.MAX_SAFE_INTEGER), "TimeOverflow");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: b.networkPassphrase,
    })
      .addOperation(
        new Contract(b.guard).call(rootMethod(b), intentScVal(draft.intent)),
      )
      .setTimebounds(0, Number(maxTime))
      .setLedgerbounds(0, draft.intent.valid_before_ledger)
      .build();
    const sim = await server.simulateTransaction(tx);
    assert(
      rpc.Api.isSimulationSuccess(sim) &&
        !rpc.Api.isSimulationRestore(sim) &&
        sim.result,
      "SimulationRejected",
      "route.unsupported",
    );
    const assembled = rpc.assembleTransaction(tx, sim).build();
    verifyEnvelopePolicy(assembled, draft, b);
    const estimate = decodeContractReceipt(sim.result.retval, !!b.migration);
    const review: Review = {
      reviewId: null,
      draft: structuredClone(draft),
      profile: b.profile,
      transactionXdr: assembled.toXDR(),
      envelopeDigest: digest(assembled.toEnvelope().toXDR()),
      intentHash: intentHash(draft.intent),
      profileHash: b.profileHash,
      observedAuthDigest: authDigest(assembled),
      preparedLedger: ledger.sequence,
      preparedTime: ledger.timestamp,
      expectedReceiveRaw: estimate.received,
      ...(estimate.migration
        ? {
            expectedDestinationSharesRaw: estimate.migration.destinationShares,
            migrationEstimate: estimate.migration,
          }
        : {}),
      feeMaximumStroops: assembled.fee,
    };
    const verified = verifyReview(
      review,
      draft,
      b,
      await reviewLedger(server, draft.intent.owner, onDiagnostic),
    );
    emitDiagnostic(onDiagnostic, {
      operation: "prepareExit",
      durationMs: normalizeDurationMs(startedAt),
      ledger: verified.preparedLedger,
      environment: b.environment,
      epoch: b.epoch,
      ok: true,
    });
    return verified;
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "prepareExit",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: bundle.environment,
      epoch: bundle.epoch,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
export function decodeContractReceipt(
  value: xdr.ScVal,
  migration = false,
): Receipt {
  const v = jsonSafe(
    (migration ? migrationSpec : spec).funcResToNative(
      migration ? "execute_migration" : "execute_exit",
      value,
    ),
  ) as Record<string, unknown>;
  assert(
    v &&
      typeof v === "object" &&
      typeof v.received === "string" &&
      typeof v.shares_spent === "string",
    "Receipt",
  );
  return {
    ...(migration
      ? {
          migration: {
            destination: String(v.destination),
            destinationShares: String(v.destination_shares),
            deposited: v.deposited as string[],
            converted: v.converted as string[],
            refundAssets: v.refund_assets as string[],
            refunds: v.refunds as string[],
          },
        }
      : {}),
    intentId: String(v.intent_id),
    intentHash: String(v.intent_hash),
    profileHash: String(v.profile_hash),
    owner: String(v.owner),
    sharesSpent: v.shares_spent,
    received: v.received,
    withdrawn: v.withdrawn as string[],
    swappedOut: v.swapped_out as string[],
    ledger: Number(v.ledger),
    timestamp: String(v.timestamp),
  };
}
export async function decodeReceipt(
  server: rpc.Server,
  bundle: DeploymentBundle,
  hash: string,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Observation> {
  return decodeKnownReceipt(server, [bundle], hash, onDiagnostic);
}
// Select from trusted pins using the actual root invocation, never a UI label.
export async function decodeKnownReceipt(
  server: rpc.Server,
  bundles: DeploymentBundle[],
  hash: string,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Observation> {
  const startedAt = performance.now();
  let b: DeploymentBundle | undefined;
  let selectedLedger: number | undefined;
  try {
    const candidates = bundles.map((bundle) => validateBundle(bundle, "read"));
    b = candidates[0];
    assert(b, "UnsupportedDeployment");
    assert(
      candidates.every(
        (candidate) => candidate.networkPassphrase === b!.networkPassphrase,
      ),
      "LookupNetwork",
    );
    const result = await server.getTransaction(hash);
    const base = {
      hash,
      observedAt: new Date().toISOString(),
      rawStatus: result.status,
    };
    if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const archived = await archivedObservation(
        b,
        hash,
        candidates.map((candidate) => candidate.guard),
        onDiagnostic,
      );
      const observation: Observation = archived ?? { ...base, state: "unknown" };
      selectedLedger = observation.ledger;
      emitDiagnostic(onDiagnostic, {
        operation: "decodeKnownReceipt",
        durationMs: normalizeDurationMs(startedAt),
        ledger: selectedLedger,
        environment: b.environment,
        epoch: b.epoch,
        provider: observation.provider,
        ok: true,
      });
      return observation;
    }
    selectedLedger = result.ledger;
    const tx = decodeEnvelope(
      result.envelopeXdr.toXDR("base64"),
      b.networkPassphrase,
    );
    assert(hex(tx.hash()) === hash, "LookupHash");
    const root = tx.operations[0];
    if (
      root?.type === "invokeHostFunction" &&
      root.func.type === "hostFunctionTypeInvokeContract"
    ) {
      const address = Address.fromScAddress(
        root.func.invokeContract.contractAddress,
      ).toString();
      const fnName = root.func.invokeContract.functionName.toString();
      b =
        candidates.find(
          (candidate) =>
            candidate.guard === address && rootMethod(candidate) === fnName,
        ) ??
        candidates.find((candidate) => candidate.guard === address) ??
        b;
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      const observation: Observation = {
        ...base,
        state: "failed",
        ledger: result.ledger,
        actualFee: result.resultXdr.feeCharged.toString(),
      };
      emitDiagnostic(onDiagnostic, {
        operation: "decodeKnownReceipt",
        durationMs: normalizeDurationMs(startedAt),
        ledger: selectedLedger,
        environment: b.environment,
        epoch: b.epoch,
        ok: true,
      });
      return observation;
    }
    let receipt: Receipt | undefined;
    try {
      assert(result.returnValue, "MissingReceipt");
      receipt = decodeContractReceipt(result.returnValue, !!b.migration);
      const op = tx.operations[0];
      assert(
        op?.type === "invokeHostFunction" &&
          op.func.type === "hostFunctionTypeInvokeContract",
        "Root",
      );
      const call = op.func.invokeContract;
      assert(
        Address.fromScAddress(call.contractAddress).toString() === b.guard &&
          call.functionName.toString() === rootMethod(b) &&
          call.args.length === 1,
        "ReceiptRoot",
      );
      const i = decodeIntent(call.args[0]!, b);
      const d: ExitDraft = {
        environment: b.environment,
        epoch: b.epoch,
        revision: 1,
        intent: i,
      };
      verifyEnvelopePolicy(tx, d, b);
      assert(
        receipt.profileHash === b.profileHash &&
          receipt.intentHash === intentHash(i) &&
          receipt.intentId === i.intent_id &&
          receipt.owner === i.owner &&
          receipt.sharesSpent === i.shares &&
          BigInt(receipt.received) >= BigInt(i.min_receive) &&
          receipt.ledger === result.ledger &&
          (!b.migration ||
            (!!receipt.migration &&
              receipt.migration.destination === b.migration.destination.address &&
              BigInt(receipt.migration.destinationShares) >=
                BigInt(i.migration!.min_destination_shares))),
        "ReceiptMismatch",
      );
    } catch {
      receipt = undefined;
    }
    const observation: Observation = {
      ...base,
      state: "succeeded",
      ledger: result.ledger,
      actualFee: result.resultXdr.feeCharged.toString(),
      provenance: receipt
        ? "live-return-metadata"
        : "confirmed-without-receipt",
      receipt,
    };
    emitDiagnostic(onDiagnostic, {
      operation: "decodeKnownReceipt",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b.environment,
      epoch: b.epoch,
      ok: true,
    });
    return observation;
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "decodeKnownReceipt",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b?.environment,
      epoch: b?.epoch,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
export async function submitExit(
  attempt: SignedAttempt,
  b: DeploymentBundle,
  server: rpc.Server,
  persist: (attempt: SignedAttempt) => Promise<void>,
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Observation> {
  const startedAt = performance.now();
  const verified = verifySigned(attempt.signedXdr, attempt.review, b);
  assert(
    verified.txHash === attempt.txHash &&
      verified.signedEnvelopeDigest === attempt.signedEnvelopeDigest,
    "AttemptDigest",
  );
  await persist(attempt); // R06/R07: failure here means no network send.
  try {
    const result = await server.sendTransaction(
      decodeEnvelope(attempt.signedXdr, b.networkPassphrase),
    );
    const observation: Observation = {
      state:
        result.status === "PENDING" || result.status === "DUPLICATE"
          ? "pending"
          : "unknown",
      hash: attempt.txHash,
      observedAt: new Date().toISOString(),
      rawStatus: result.status,
    };
    emitDiagnostic(onDiagnostic, {
      operation: "submitExit",
      durationMs: normalizeDurationMs(startedAt),
      environment: b.environment,
      epoch: b.epoch,
      ok: true,
    });
    return observation;
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "submitExit",
      durationMs: normalizeDurationMs(startedAt),
      environment: b.environment,
      epoch: b.epoch,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      state: "unknown",
      hash: attempt.txHash,
      observedAt: new Date().toISOString(),
    };
  }
}
export async function* watchExit(
  hash: string,
  lookup: () => Promise<Observation>,
  signal: AbortSignal,
): AsyncGenerator<Observation> {
  let n = 0;
  while (!signal.aborted) {
    let observation: Observation;
    try {
      observation = await lookup();
    } catch {
      observation = {
        hash,
        state: "unknown",
        observedAt: new Date().toISOString(),
      };
    }
    if (signal.aborted) return;
    yield observation;
    if (observation.state === "succeeded" || observation.state === "failed")
      return;
    const delay =
      n++ < 16 ? Math.min(4000, 1000 * 2 ** Math.min(n - 1, 2)) : 15000;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}

/** Horizon supplies signed envelope/result confirmation after an RPC retention window.
 * It does not provide contract return metadata, so this path never invents a guard receipt. */
export async function archivedObservation(
  b: DeploymentBundle,
  hash: string,
  guards: string[] = [b.guard],
  onDiagnostic?: RpcDiagnosticCallback,
): Promise<Observation | undefined> {
  if (
    b.environment !== "testnet" ||
    b.networkPassphrase !== Networks.TESTNET ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    return;
  const startedAt = performance.now();
  let selectedLedger: number | undefined;
  try {
    const response = await fetch(
      "https://horizon-testnet.stellar.org/transactions/" + hash,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) {
      emitDiagnostic(onDiagnostic, {
        operation: "archivedObservation",
        durationMs: normalizeDurationMs(startedAt),
        environment: b.environment,
        epoch: b.epoch,
        provider: "horizon-testnet.stellar.org",
        ok: false,
        error: `HTTP ${response.status}`,
      });
      return;
    }
    const r = (await response.json()) as {
      hash: string;
      envelope_xdr: string;
      result_xdr: string;
      successful: boolean;
      ledger: number;
      fee_charged: string;
      created_at: string;
    };
    const tx = decodeEnvelope(r.envelope_xdr, b.networkPassphrase),
      result = xdr.TransactionResult.fromXDR(r.result_xdr, "base64");
    assert(
      r.hash === hash &&
        hex(tx.hash()) === hash &&
        Number.isSafeInteger(r.ledger) &&
        r.ledger > 0 &&
        typeof r.successful === "boolean",
      "ArchiveHash",
    );
    selectedLedger = r.ledger;
    const success = result.result.type === "txSuccess";
    assert(
      success === r.successful &&
        result.feeCharged.toString() === r.fee_charged,
      "ArchiveResult",
    );
    const root = tx.operations[0];
    const guarded =
      root?.type === "invokeHostFunction" &&
      root.func.type === "hostFunctionTypeInvokeContract" &&
      ["execute_exit", "execute_migration"].includes(
        root.func.invokeContract.functionName.toString(),
      ) &&
      guards.includes(
        Address.fromScAddress(
          root.func.invokeContract.contractAddress,
        ).toString(),
      );
    // Horizon can index a new success before RPC. Keep checking for its committed
    // return metadata instead of permanently caching a receipt-less terminal state.
    const awaitingReceipt =
      success &&
      guarded &&
      (!Number.isFinite(Date.parse(r.created_at)) ||
        Date.now() - Date.parse(r.created_at) < 600000);
    const observation: Observation = {
      hash,
      state: awaitingReceipt ? "pending" : success ? "succeeded" : "failed",
      ledger: r.ledger,
      actualFee: result.feeCharged.toString(),
      observedAt: new Date().toISOString(),
      provider: "horizon-testnet.stellar.org",
      provenance: awaitingReceipt
        ? "confirmed-without-receipt"
        : "historical-archive",
      rawStatus: awaitingReceipt
        ? "SUCCESS_AWAITING_RECEIPT"
        : success
          ? "SUCCESS"
          : "FAILED",
    };
    emitDiagnostic(onDiagnostic, {
      operation: "archivedObservation",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b.environment,
      epoch: b.epoch,
      provider: "horizon-testnet.stellar.org",
      ok: true,
    });
    return observation;
  } catch (error) {
    emitDiagnostic(onDiagnostic, {
      operation: "archivedObservation",
      durationMs: normalizeDurationMs(startedAt),
      ledger: selectedLedger,
      environment: b.environment,
      epoch: b.epoch,
      provider: "horizon-testnet.stellar.org",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
}
