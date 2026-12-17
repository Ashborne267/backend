import { it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  prunePendingRecords,
  readPendingRecords,
  listRecoveryRecords,
  diagnoseRecoveryStorage,
  rememberPending,
  rememberObservation,
  recoveryKey,
} from "./recovery.js";
import {
  SyntheticClockLedger,
  memoryStorage as storage,
} from "./test-fixture.js";
const clock = new SyntheticClockLedger({ timestamp: 1793095200 });
const pointer = {
  environment: "testnet",
  epoch: "fixture",
  hash: "01".repeat(32),
  intentHash: "02".repeat(32),
  createdAt: clock.iso(),
};
it("keeps valid recovery records when adjacent entries are corrupt or have the wrong identity", () => {
  const s = storage();
  expect(rememberPending(pointer, s)).toBe(true);
  s.setItem("mierkhat.pending.testnet.corrupt", "{");
  s.setItem("mierkhat.pending.testnet.spoof", JSON.stringify(pointer));
  s.setItem(
    "mierkhat.pending.testnet.invalid",
    JSON.stringify({ ...pointer, createdAt: null }),
  );
  expect(readPendingRecords(s)).toEqual([pointer]);
});
it("never persists a signed payload through the public pointer interface", () => {
  const s = storage();
  expect(
    rememberPending({ ...pointer, signedXdr: "secret" } as typeof pointer, s),
  ).toBe(false);
  expect(s.length).toBe(0);
});
it("preserves terminal evidence against a delayed unknown observation", () => {
  const s = storage();
  const obsClock = new SyntheticClockLedger({ timestamp: 1793095200 });
  rememberPending(pointer, s);
  obsClock.advanceTime(5);
  rememberObservation(
    pointer,
    { hash: pointer.hash, state: "succeeded", observedAt: obsClock.iso() },
    s,
  );
  obsClock.advanceTime(5);
  rememberObservation(
    pointer,
    { hash: pointer.hash, state: "unknown", observedAt: obsClock.iso() },
    s,
  );
  expect(rememberPending(pointer, s)).toBe(true);
  expect(readPendingRecords(s)[0]?.state).toBe("succeeded");
  expect(
    rememberObservation(
      pointer,
      { hash: "ff".repeat(32), state: "failed", observedAt: pointer.createdAt },
      s,
    ),
  ).toBe(false);
});
it("returns a usable failure signal when storage is denied", () => {
  const s = {
    getItem() {
      throw Error("denied");
    },
    setItem() {
      throw Error("denied");
    },
  };
  expect(rememberPending(pointer, s)).toBe(false);
  expect(
    rememberObservation(
      pointer,
      { hash: pointer.hash, state: "pending", observedAt: pointer.createdAt },
      s,
    ),
  ).toBe(false);
});

it("replaces a corrupt record at the same hash instead of treating available storage as denied", () => {
  const s = storage();
  s.setItem(recoveryKey(pointer), "{");
  expect(rememberPending(pointer, s)).toBe(true);
  expect(readPendingRecords(s)).toEqual([pointer]);
});

it("keeps terminal evidence when another tab writes after reading an old pending value", () => {
  const s = storage();
  rememberPending(pointer, s);
  let raced = false;
  const otherTab = {
    getItem(key: string) {
      const old = s.getItem(key);
      if (!raced && key === recoveryKey(pointer)) {
        raced = true;
        expect(rememberObservation(pointer, {
          hash: pointer.hash, state: "succeeded", observedAt: pointer.createdAt,
        }, s)).toBe(true);
      }
      return old;
    },
    setItem: s.setItem,
  };
  expect(rememberPending({ ...pointer, state: "unknown" }, otherTab)).toBe(true);
  expect(JSON.parse(s.getItem(recoveryKey(pointer))!).state).toBe("unknown");
  const reloaded = readPendingRecords(s);
  expect(reloaded).toHaveLength(1);
  expect(reloaded[0]).toMatchObject({ terminal: true, state: "succeeded" });
});

it("promotes legacy terminal records and ignores corrupt terminal sidecars", () => {
  const s = storage();
  const legacy = { ...pointer, state: "failed", terminal: true };
  s.setItem(recoveryKey(pointer), JSON.stringify(legacy));
  expect(rememberPending(pointer, s)).toBe(true);
  s.setItem(recoveryKey(pointer), JSON.stringify(pointer));
  expect(readPendingRecords(s)).toEqual([legacy]);
  const other = { ...pointer, hash: "ab".repeat(32) };
  s.setItem(`mierkhat.terminal.testnet.${other.hash}`, "{");
  expect(rememberPending(other, s)).toBe(true);
  expect(readPendingRecords(s)).toContainEqual(other);
});

it("prefers terminal sidecars over older legacy terminal records regardless of key order", () => {
  const s = storage();
  rememberObservation(pointer, { hash: pointer.hash, state: "succeeded", observedAt: pointer.createdAt }, s);
  s.setItem(recoveryKey(pointer), JSON.stringify({ ...pointer, state: "failed", terminal: true }));
  expect(readPendingRecords(s)[0]?.state).toBe("succeeded");
  expect(readPendingRecords({ ...s, key: n => s.key(s.length - 1 - n) })[0]?.state).toBe("succeeded");
});

it("detects silent no-op storage and read-restricted sessions without throwing", () => {
  const noopStorage = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: () => {},
  };
  expect(rememberPending(pointer, noopStorage)).toBe(false);
  expect(readPendingRecords(noopStorage)).toEqual([]);

  const restrictedStorage = {
    get length(): number {
      throw new Error("SecurityError");
    },
    key: () => {
      throw new Error("SecurityError");
    },
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("SecurityError");
    },
  };
  expect(rememberPending(pointer, restrictedStorage)).toBe(false);
  expect(readPendingRecords(restrictedStorage)).toEqual([]);
});

it("prunes one old entry alongside a current pending pointer without removing another identity's records or retaining signed bytes (#87)", () => {
  const s = storage();
  const ownerA = Keypair.random().publicKey();
  const ownerB = Keypair.random().publicKey();
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;

  const oldEntryA = {
    ...pointer,
    owner: ownerA,
    hash: "11".repeat(32),
    createdAt: "2026-12-01T00:00:00.000Z", // 16 days old (> 7d)
  };
  const recentPendingA = {
    ...pointer,
    owner: ownerA,
    hash: "22".repeat(32),
    state: "pending" as const,
    createdAt: "2026-12-16T23:00:00.000Z", // 1 hour old (<= 7d)
  };
  const oldEntryOtherIdentity = {
    ...pointer,
    owner: ownerB,
    hash: "33".repeat(32),
    createdAt: "2026-12-01T00:00:00.000Z", // 16 days old, different identity
  };

  expect(rememberPending(oldEntryA, s)).toBe(true);
  expect(rememberPending(recentPendingA, s)).toBe(true);
  expect(rememberPending(oldEntryOtherIdentity, s)).toBe(true);
  // Attempting to store signed bytes is rejected and never retained.
  expect(
    rememberPending(
      { ...recentPendingA, hash: "44".repeat(32), signedXdr: "AAAA" } as typeof recentPendingA,
      s,
    ),
  ).toBe(false);

  const removed = prunePendingRecords(s, {
    now,
    maxAgeMs,
    owner: ownerA,
  });
  expect(removed).toBe(1);

  const remaining = readPendingRecords(s);
  expect(remaining).toHaveLength(2);
  expect(remaining.map((r) => r.hash).sort()).toEqual([
    recentPendingA.hash,
    oldEntryOtherIdentity.hash,
  ]);
  for (let i = 0; i < s.length; i++) {
    const raw = s.getItem(s.key(i)!)!;
    expect(raw).not.toContain("signedXdr");
    expect(raw).not.toContain("AAAA");
  }
});

it("reports empty, blocked, partial, and ok storage diagnostics without exposing stored content or removing healthy pointers", () => {
  const empty = storage();
  expect(diagnoseRecoveryStorage(empty)).toEqual({
    status: "empty",
    records: [],
    healthyCount: 0,
    unreadableCount: 0,
    blocked: false,
  });

  const blocked = {
    get length(): number {
      throw new Error("SecurityError: storage denied");
    },
    key: () => null,
    getItem: () => null,
  };
  expect(diagnoseRecoveryStorage(blocked)).toEqual({
    status: "blocked",
    records: [],
    healthyCount: 0,
    unreadableCount: 0,
    blocked: true,
  });

  const blockedGetItem = {
    length: 1,
    key: () => recoveryKey(pointer),
    getItem: () => {
      throw new Error("SecurityError: getItem denied");
    },
  };
  expect(diagnoseRecoveryStorage(blockedGetItem).status).toBe("blocked");

  const partial = storage();
  expect(rememberPending(pointer, partial)).toBe(true);
  const signedBytes = "AAAA_SECRET_SIGNED_BYTES";
  partial.setItem("mierkhat.pending.testnet.corrupt", "{bad-json");
  partial.setItem(
    `mierkhat.pending.testnet.${"aa".repeat(32)}`,
    JSON.stringify({ ...pointer, hash: "aa".repeat(32), signedXdr: signedBytes }),
  );
  partial.setItem("mierkhat.pending.testnet.spoof", JSON.stringify(pointer));

  const diag = diagnoseRecoveryStorage(partial);
  expect(diag.status).toBe("partial");
  expect(diag.blocked).toBe(false);
  expect(diag.healthyCount).toBe(1);
  expect(diag.unreadableCount).toBe(3);
  expect(diag.records).toEqual([pointer]);
  expect(JSON.stringify(diag)).not.toContain(signedBytes);
  expect(JSON.stringify(diag)).not.toContain("bad-json");
  expect(partial.getItem(recoveryKey(pointer))).toBe(JSON.stringify(pointer));

  const healthy = storage();
  expect(rememberPending(pointer, healthy)).toBe(true);
  expect(diagnoseRecoveryStorage(healthy)).toEqual({
    status: "ok",
    records: [pointer],
    healthyCount: 1,
    unreadableCount: 0,
    blocked: false,
  });
});

it("lists read-only recovery records scoped to an environment with ordering and mixed corrupt entries", () => {
  const s = storage();
  const testnetOlder = {
    ...pointer,
    environment: "testnet" as const,
    hash: "11".repeat(32),
    createdAt: "2026-10-27T09:00:00.000Z",
  };
  const testnetNewer = {
    ...pointer,
    environment: "testnet" as const,
    hash: "22".repeat(32),
    createdAt: "2026-10-27T11:00:00.000Z",
  };
  const testnetTerminal = {
    ...pointer,
    environment: "testnet" as const,
    hash: "33".repeat(32),
    createdAt: "2026-10-27T12:00:00.000Z",
    state: "succeeded" as const,
    terminal: true,
  };
  const localRecord = {
    ...pointer,
    environment: "local" as const,
    hash: "44".repeat(32),
    createdAt: "2026-10-27T10:30:00.000Z",
  };

  expect(rememberPending(testnetOlder, s)).toBe(true);
  expect(rememberPending(testnetNewer, s)).toBe(true);
  expect(rememberPending(testnetTerminal, s)).toBe(true);
  expect(rememberPending(localRecord, s)).toBe(true);

  const signedBytes = "SECRET_SIGNED_PAYLOAD";
  s.setItem("mierkhat.pending.testnet.corrupt", "{");
  s.setItem(
    `mierkhat.pending.testnet.${"55".repeat(32)}`,
    JSON.stringify({ ...testnetOlder, hash: "55".repeat(32), signedXdr: signedBytes }),
  );
  s.setItem("mierkhat.pending.local.corrupt", "not-json");

  const testnetList = listRecoveryRecords(s, "testnet");
  expect(Object.isFrozen(testnetList)).toBe(true);
  expect(Object.isFrozen(testnetList[0])).toBe(true);
  expect(testnetList).toEqual([testnetNewer, testnetOlder, testnetTerminal]);
  expect(JSON.stringify(testnetList)).not.toContain(signedBytes);

  const localList = listRecoveryRecords(s, "local");
  expect(localList).toEqual([localRecord]);

  expect(readPendingRecords(s, "testnet")).toEqual([
    testnetNewer,
    testnetOlder,
    testnetTerminal,
  ]);
  // Other environment records remain retained in storage.
  expect(s.getItem(recoveryKey(localRecord))).toBe(JSON.stringify(localRecord));
  expect(diagnoseRecoveryStorage(s, "testnet").unreadableCount).toBe(2);
  expect(diagnoseRecoveryStorage(s, "local").unreadableCount).toBe(1);
});
