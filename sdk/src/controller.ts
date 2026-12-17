import { assert, verifyReview, verifySigned } from "./policy.js";
import type {
  DeploymentBundle,
  ExitDraft,
  Ledger,
  Review,
  SignedAttempt,
  WalletAdapter,
} from "./model.js";
// One unresolved prompt per account even after a view invalidates its result.
const prompts = new Set<string>();
export function reserveWalletPrompt(owner: string): () => void {
  assert(!prompts.has(owner), "PromptOpen", "wallet.prompt");
  prompts.add(owner);
  return () => {
    prompts.delete(owner);
  };
}

export type ReviewLifecycleSnapshot =
  | {
      readonly status: "idle";
      readonly generation: number;
    }
  | {
      readonly status: "draft";
      readonly generation: number;
      readonly revision: number;
      readonly draft: Readonly<ExitDraft>;
    }
  | {
      readonly status: "preparing";
      readonly generation: number;
      readonly revision: number;
      readonly draft: Readonly<ExitDraft>;
    }
  | {
      readonly status: "review";
      readonly generation: number;
      readonly revision: number;
      readonly draft: Readonly<ExitDraft>;
      readonly review: Readonly<Review>;
    }
  | {
      readonly status: "signing";
      readonly generation: number;
      readonly revision: number;
      readonly draft: Readonly<ExitDraft>;
      readonly review: Readonly<Review>;
    }
  | {
      readonly status: "signed";
      readonly generation: number;
      readonly revision: number;
      readonly draft: Readonly<ExitDraft>;
      readonly review: Readonly<Review>;
      readonly signed: Readonly<SignedAttempt>;
    };

export class ExitController {
  private generation = 0;
  private revision = 0;
  private current?: ExitDraft;
  private state: ReviewLifecycleSnapshot = Object.freeze({
    status: "idle",
    generation: 0,
  });
  private listeners = new Set<(snapshot: ReviewLifecycleSnapshot) => void>();
  snapshot(): ReviewLifecycleSnapshot {
    return this.state;
  }
  subscribe(listener: (snapshot: ReviewLifecycleSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit(next: ReviewLifecycleSnapshot): void {
    this.state = Object.freeze(next);
    for (const listener of this.listeners) listener(this.state);
  }
  invalidate(): void {
    this.generation++;
    this.current = undefined;
    this.emit({ status: "idle", generation: this.generation });
  }
  setDraft(draft: ExitDraft): void {
    this.generation++;
    this.revision = draft.revision;
    this.current = structuredClone(draft);
    this.emit({
      status: "draft",
      generation: this.generation,
      revision: this.revision,
      draft: Object.freeze(structuredClone(draft)),
    });
  }
  async prepare(
    work: (draft: ExitDraft) => Promise<Review>,
  ): Promise<Review | undefined> {
    assert(this.current, "MissingDraft");
    const generation = this.generation;
    const draft = structuredClone(this.current);
    this.emit({
      status: "preparing",
      generation,
      revision: this.revision,
      draft: Object.freeze(structuredClone(draft)),
    });
    let review: Review;
    try {
      review = await work(draft);
    } catch (error) {
      if (generation !== this.generation) return;
      this.emit({
        status: "draft",
        generation,
        revision: this.revision,
        draft: Object.freeze(structuredClone(draft)),
      });
      throw error;
    }
    if (generation !== this.generation || draft.revision !== this.revision)
      return;
    this.emit({
      status: "review",
      generation,
      revision: this.revision,
      draft: Object.freeze(structuredClone(draft)),
      review: Object.freeze(structuredClone(review)),
    });
    return review;
  }
  async signExit(
    review: Review,
    b: DeploymentBundle,
    wallet: WalletAdapter,
    ledger: () => Promise<Ledger & { sourceSequence: string }>,
    checkDeployment: () => Promise<unknown>,
  ): Promise<SignedAttempt | undefined> {
    assert(this.current, "MissingDraft");
    const generation = this.generation;
    const draft = structuredClone(this.current);
    const wasSigning = this.state.status === "signing";
    if (!wasSigning) {
      this.emit({
        status: "signing",
        generation,
        revision: this.revision,
        draft: Object.freeze(structuredClone(draft)),
        review: Object.freeze(structuredClone(review)),
      });
    }
    let release: (() => void) | undefined;
    try {
      const identity = await wallet.identity();
      if (
        identity.address !== draft.intent.owner ||
        identity.networkPassphrase !== b.networkPassphrase
      ) {
        if (generation === this.generation) this.invalidate();
        assert(false, "Identity", "wallet.changed");
      }
      await checkDeployment();
      const context = await ledger();
      assert(typeof context.sourceSequence === "string", "MissingSourceSequence");
      verifyReview(review, draft, b, context);
      assert(
        generation === this.generation,
        "PromptInvalidated",
        "wallet.changed",
      );
      release = reserveWalletPrompt(identity.address);
      const signed = await wallet.sign(
        review.transactionXdr,
        b.networkPassphrase,
        identity.address,
      );
      const after = await wallet.identity();
      if (
        after.address !== identity.address ||
        after.networkPassphrase !== identity.networkPassphrase
      ) {
        if (generation === this.generation) this.invalidate();
        return;
      }
      if (
        generation !== this.generation ||
        draft.revision !== this.revision
      )
        return;
      const attempt = verifySigned(signed, review, b);
      if (
        generation !== this.generation ||
        draft.revision !== this.revision
      )
        return;
      this.emit({
        status: "signed",
        generation,
        revision: this.revision,
        draft: Object.freeze(structuredClone(draft)),
        review: Object.freeze(structuredClone(review)),
        signed: Object.freeze(structuredClone(attempt)),
      });
      return attempt;
    } catch (error) {
      if (generation === this.generation && !wasSigning && this.state.status === "signing") {
        this.emit({
          status: "review",
          generation,
          revision: this.revision,
          draft: Object.freeze(structuredClone(draft)),
          review: Object.freeze(structuredClone(review)),
        });
      }
      throw error;
    } finally {
      release?.();
    }
  }
}
export interface PendingPointer {
  environment: string;
  epoch: string;
  hash: string;
  intentHash: string;
  createdAt: string;
}
export function persistPending(
  pointer: PendingPointer,
  storage: Pick<Storage, "getItem" | "setItem">,
): boolean {
  try {
    const key = `mierkhat.pending.${pointer.environment}.${pointer.hash}`;
    storage.setItem(key, JSON.stringify(pointer));
    return storage.getItem(key) !== null;
  } catch {
    return false;
  }
}
