import { MierkhatError } from "./amount.js";
import { ExitController } from "./controller.js";
import { loadDeployment, reviewLedger } from "./rpc.js";
import type {
  DeploymentBundle,
  Review,
  SignedAttempt,
  WalletAdapter,
} from "./model.js";
import type { rpc } from "@stellar/stellar-sdk";

export type WalletCancelReason = "aborted" | "declined" | "invalidated";

export type SignExitOutcome =
  | { status: "signed"; attempt: SignedAttempt }
  | { status: "cancelled"; reason: WalletCancelReason };

export class WalletDeclinedError extends MierkhatError {
  constructor(message = "Wallet prompt declined") {
    super("WalletDeclined", "wallet.declined", true);
    this.name = "WalletDeclinedError";
    if (message !== "WalletDeclined") this.cause = message;
  }
}

const CANCEL_CODES = new Set<unknown>([
  "USER_DECLINED",
  "ACTION_REQUEST_REJECTED",
  "CANCELLED",
  "ABORT_ERR",
  4001,
]);

export function isWalletCancelError(error: unknown): boolean {
  if (error instanceof WalletDeclinedError) return true;
  if (error instanceof MierkhatError) return error.code === "WalletDeclined";
  if (error instanceof Error) {
    if (error.name === "AbortError") return true;
    const code = (error as { code?: unknown }).code;
    if (CANCEL_CODES.has(code)) return true;
    if (/\b(declin(ed|e)?|cancel(led|ed)?|reject(ed)?|denied)\b/i.test(error.message)) {
      return true;
    }
  }
  return false;
}

export async function signExit(
  review: Review,
  bundle: DeploymentBundle,
  wallet: WalletAdapter,
  server: rpc.Server,
  signal?: AbortSignal,
): Promise<SignExitOutcome> {
  const controller = new ExitController();
  controller.setDraft(review.draft);
  const abort = () => controller.invalidate();
  if (signal?.aborted) {
    abort();
    return { status: "cancelled", reason: "aborted" };
  }
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const attempt = await controller.signExit(
      review,
      bundle,
      wallet,
      () => reviewLedger(server, review.draft.intent.owner),
      () => loadDeployment(bundle, server, review.draft.intent.owner),
    );
    if (!attempt) {
      return {
        status: "cancelled",
        reason: signal?.aborted ? "aborted" : "invalidated",
      };
    }
    return { status: "signed", attempt };
  } catch (error) {
    if (signal?.aborted) return { status: "cancelled", reason: "aborted" };
    if (isWalletCancelError(error)) return { status: "cancelled", reason: "declined" };
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
