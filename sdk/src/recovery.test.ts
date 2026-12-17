import { it, expect } from "vitest";
import {
  readPendingRecords,
  listRecoveryRecords,
  diagnoseRecoveryStorage,
  rememberPending,
  rememberObservation,
  recoveryKey,
} from "./recovery.js";
const pointer = {
  environment: "testnet",
  epoch: "fixture",
  hash: "01".repeat(32),
  intentHash: "02".repeat(32),
  createdAt: "2026-10-27T10:00:00.000Z",
};
function storage() {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (n: number) => [...data.keys()][n] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
}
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
  rememberPending(pointer, s);
  rememberObservation(
    pointer,
    { hash: pointer.hash, state: "succeeded", observedAt: pointer.createdAt },
    s,
  );
  rememberObservation(
    pointer,
    { hash: pointer.hash, state: "unknown", observedAt: pointer.createdAt },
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
