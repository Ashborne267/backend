import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { inspectSigned, bundleSchema, type SetupReview } from "@mierkhat/sdk";
import { sdkFixture } from "../sdk/src/test-fixture.js";
import { Store } from "../src/store.js";
import { createApp } from "../src/app.js";
import { SetupService } from "../src/setup.js";
import actualSetup from "../sdk/fixtures/testnet-setup.json" with { type: "json" };
import registry from "../sdk/deployments/index.json" with { type: "json" };
import { WatchService } from "../src/watches.js";
import { Providers } from "../src/providers.js";
import { closePool, trackPool } from "../src/close-pool.js";
import {
  buildSyntheticQueueBatch,
  insertSyntheticQueueBatch,
} from "../src/synthetic-queue.js";
let postgres: EmbeddedPostgres, pool: Pool, store: Store, directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "mierkhat-pg-"));
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const value = typeof address === "object" && address ? address.port : 0;
      s.close(() => resolve(value));
    });
  });
  const password = randomBytes(24).toString("hex");
  postgres = new EmbeddedPostgres({
    databaseDir: directory,
    port,
    user: "postgres",
    password,
    persistent: false,
    initdbFlags: ["--locale=C", "--lc-messages=C"],
    onLog: () => {},
    onError: () => {},
    postgresFlags: ["-h", "127.0.0.1"],
  });
  await postgres.initialise();
  await postgres.start();
  pool = trackPool(new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password,
    database: "postgres",
    max: 5,
  }));
  store = new Store(pool, randomBytes(32));
  const firstRun = await store.migrate();
  expect(firstRun.map((e) => [e.migrationId, e.status])).toEqual([
    ["001_initial.sql", "applied"],
    ["002_setup_jobs.sql", "applied"],
    ["003_restore_jobs.sql", "applied"],
    ["004_withdrawal_watches.sql", "applied"],
  ]);
  const secondRun = await store.migrate();
  expect(secondRun.map((e) => [e.migrationId, e.status])).toEqual([
    ["001_initial.sql", "already_applied"],
    ["002_setup_jobs.sql", "already_applied"],
    ["003_restore_jobs.sql", "already_applied"],
    ["004_withdrawal_watches.sql", "already_applied"],
  ]);
});
afterAll(async () => {
  if (pool) await closePool(pool);
  await postgres?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE withdrawal_watches,reviews,attempts,submission_keys,signed_payloads,worker_leases,setup_jobs CASCADE",
  );
});
function attempt() {
  const f = sdkFixture();
  f.tx.sign(f.key);
  return { f, a: inspectSigned(f.tx.toXDR(), f.bundle) };
}

it("isolates recorded setup transactions from another requested network", async () => {
  const bundle = bundleSchema.parse(registry[0]);
  const setup = new SetupService(store, new Providers({}, {}), bundle);
  const fixture = actualSetup[0]!;
  const hash = await setup.record(fixture.signedXdr, fixture.review as SetupReview);
  const observation = { hash, state: "succeeded", observedAt: new Date().toISOString() };
  await pool.query("UPDATE setup_jobs SET state='succeeded',observation=$1 WHERE tx_hash=$2", [observation, hash]);
  const app = await createApp({ store, setup, providers: new Providers({}, {}), bundles: [bundle], origins: [] });
  try {
    const testnet = await app.inject(`/v1/transactions/${hash}?environment=testnet`);
    expect(testnet.statusCode).toBe(200);
    expect(testnet.json()).toEqual(observation);
    const mainnet = await app.inject(`/v1/transactions/${hash}?environment=mainnet`);
    expect(mainnet.statusCode).toBe(422);
    expect(mainnet.json().code).toBe("UnsupportedDeployment");
  } finally { await app.close(); }
});
it("serves real HTTP through the Vercel adapter with persistent database access and closed scheduler authorization", async () => {
  const prior = {
    VERCEL: process.env.VERCEL,
    DATABASE_URL: process.env.DATABASE_URL,
    PAYLOAD_KEY: process.env.PAYLOAD_KEY,
    CRON_SECRET: process.env.CRON_SECRET,
  };
  process.env.VERCEL = "1";
  process.env.DATABASE_URL = `postgresql://postgres:${encodeURIComponent(String(pool.options.password))}@127.0.0.1:${pool.options.port}/postgres`;
  process.env.PAYLOAD_KEY = randomBytes(32).toString("hex");
  delete process.env.CRON_SECRET;
  const { default: handler } = await import(
    new URL("../api/index.js", import.meta.url).href
  );
  const runtime = await import(
    new URL("../dist/server.js", import.meta.url).href
  );
  const server = httpServer((request, response) => {
    void handler(request, response).catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Missing listener");
    const base = `http://127.0.0.1:${address.port}`;
    const health = await fetch(base + "/v1/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ready",
      enabledDeployments: 8,
    });
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(base + "/v1/internal/run")).status).toBe(401);
    expect(
      (
        await fetch(base + "/v1/exit/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"owner":"invalid","shares":"25"}',
        })
      ).status,
    ).toBe(400);
    expect((await fetch(base + "/v1/missing")).status).toBe(404);
    const unknownEpoch = await fetch(
      base +
        "/v1/accounts/" +
        sdkFixture().draft.intent.owner +
        "?epoch=unknown",
    );
    expect(unknownEpoch.status).toBe(422);
    expect((await unknownEpoch.json()).code).toBe("UnsupportedDeployment");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.shutdown();
    for (const [key, value] of Object.entries(prior))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
describe("R04/R06/R07 durable PostgreSQL tracking", () => {
  it("encrypts exact bytes, survives a new Store, and deduplicates concurrent records", async () => {
    const { a } = attempt();
    const rows = await Promise.all([
      store.record(a, "same-key-for-attempt"),
      store.record(a, "same-key-for-attempt"),
    ]);
    expect(rows[0]!.tx_hash).toBe(rows[1]!.tx_hash);
    const payload = (await pool.query("SELECT encrypted FROM signed_payloads"))
      .rows[0].encrypted;
    expect(payload.toString()).not.toContain(a.signedXdr);
    expect(store.unseal(payload, a.environment + ":" + a.txHash)).toBe(
      a.signedXdr,
    );
    expect(() => store.unseal(payload, a.environment + ":wrong")).toThrow();
    const other = attempt();
    await expect(store.record(other.a, "same-key-for-attempt")).rejects.toThrow(
      "IdempotencyConflict",
    );
    expect(
      (await pool.query("SELECT count(*) FROM attempts")).rows[0].count,
    ).toBe("1");
  });
  it("rejects replacement signature bytes at the same transaction hash", async () => {
    const { a, f } = attempt();
    await store.record(a, "attempt-key-000001");
    f.tx.sign(f.key);
    const changed = {
      ...a,
      signedEnvelopeDigest: "ab".repeat(32),
      signedXdr: f.tx.toXDR(),
    };
    await expect(store.record(changed, "attempt-key-000002")).rejects.toThrow(
      "EnvelopeConflict",
    );
  });
  it("elects exactly one owner across concurrent lease contenders", async () => {
    const { a } = attempt();
    await store.record(a, "concurrent-lease-stress");
    for (let round = 0; round < 30; round++) {
      const workers = Array.from({ length: 8 }, () => randomUUID());
      const claims = await Promise.all(
        workers.map((worker) => store.claim(worker)),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      const lease = (await pool.query("SELECT worker_id FROM worker_leases"))
        .rows;
      expect(lease).toHaveLength(1);
      expect(lease[0].worker_id).toBe(workers[claims.findIndex(Boolean)]);
      await pool.query("DELETE FROM worker_leases");
    }
  });
  it("claims one lease, recovers expiry, and preserves terminal CAS", async () => {
    const { a } = attempt();
    await store.record(a, "attempt-key-000003");
    const worker = randomUUID();
    const [one, two] = await Promise.all([
      store.claim(worker),
      store.claim(randomUUID()),
    ]);
    expect([one, two].filter(Boolean)).toHaveLength(1);
    const row = one ?? two!;
    const owner = (await pool.query("SELECT worker_id FROM worker_leases"))
      .rows[0].worker_id;
    expect(
      await store.update(
        row,
        {
          hash: a.txHash,
          state: "succeeded",
          ledger: 123,
          observedAt: new Date().toISOString(),
        },
        owner,
      ),
    ).toBe(true);
    expect(
      await store.update(row, {
        hash: a.txHash,
        state: "unknown",
        observedAt: new Date().toISOString(),
      }),
    ).toBe(false);
    expect((await store.getAttempt(a.environment, a.txHash))!.state).toBe(
      "succeeded",
    );
    expect(
      (await pool.query("SELECT count(*) FROM signed_payloads")).rows[0].count,
    ).toBe("0");
  });
  it("enriches a receipt-less success once without permitting terminal replacement", async () => {
    const { a, f } = attempt();
    await store.record(a, "receipt-enrichment-attempt");
    const pending = (await store.getAttempt(a.environment, a.txHash))!;
    await store.update(pending, {
      hash: a.txHash,
      state: "succeeded",
      ledger: 123,
      observedAt: new Date().toISOString(),
      provider: "horizon-testnet.stellar.org",
    });
    const terminal = (await store.getAttempt(a.environment, a.txHash))!;
    const receipt = {
      intentId: f.draft.intent.intent_id,
      intentHash: a.review.intentHash,
      profileHash: f.bundle.profileHash,
      owner: f.draft.intent.owner,
      sharesSpent: f.draft.intent.shares,
      received: "1",
      withdrawn: ["1", "1"],
      swappedOut: ["1", "1"],
      ledger: 123,
      timestamp: "1",
    };
    const observation = {
      hash: a.txHash,
      state: "succeeded" as const,
      ledger: 123,
      observedAt: new Date().toISOString(),
      receipt,
    };
    expect(await store.enrichReceipt(terminal, observation)).toBe(true);
    expect(await store.enrichReceipt(terminal, observation)).toBe(false);
    const enriched = (await store.getAttempt(a.environment, a.txHash))!;
    expect(enriched.observation?.receipt).toEqual(receipt);
    expect(await store.enrichReceipt(enriched, observation)).toBe(false);
    expect(
      await store.update(enriched, {
        hash: a.txHash,
        state: "unknown",
        observedAt: new Date().toISOString(),
      }),
    ).toBe(false);
    await expect(
      store.enrichReceipt(enriched, {
        ...observation,
        receipt: { ...receipt, owner: f.bundle.guard },
      }),
    ).rejects.toThrow("ReceiptMismatch");
    expect((await pool.query("SELECT 1 FROM signed_payloads")).rowCount).toBe(
      0,
    );
  });
  it("records before send and resumes after a crashed lease", async () => {
    const { a } = attempt();
    await store.record(a, "attempt-key-000004");
    const initial = await store.claim(randomUUID());
    expect(initial?.encrypted).toBeTruthy();
    await pool.query(
      "UPDATE worker_leases SET lease_until=now()-interval '1 second'",
    );
    const recovered = await store.claim(randomUUID());
    expect(recovered?.tx_hash).toBe(a.txHash);
    expect(
      store.unseal(recovered!.encrypted!, a.environment + ":" + a.txHash),
    ).toBe(a.signedXdr);
  });
  it("never exposes expired encrypted payloads to a recovery worker", async () => {
    const { a } = attempt();
    await store.record(a, "attempt-key-expired-0001");
    await pool.query(
      "UPDATE signed_payloads SET expires_at=now()-interval '1 second'",
    );
    const row = await store.claim(randomUUID());
    expect(row?.tx_hash).toBe(a.txHash);
    expect(row?.encrypted).toBeNull();
  });
  it("renews only the current live lease and never revives an expired owner", async () => {
    const { a } = attempt();
    await store.record(a, "renew-lease-attempt-0001");
    const worker = randomUUID();
    const row = (await store.claim(worker))!;
    expect(await store.renewLease(row, randomUUID())).toBe(false);
    expect(await store.renewLease(row, worker)).toBe(true);
    await pool.query(
      "UPDATE worker_leases SET lease_until=now()-interval '1 second'",
    );
    expect(await store.renewLease(row, worker)).toBe(false);
  });
  it("persists unsigned reviews and handles expired/wrong-environment lookup", async () => {
    const { f } = attempt();
    const saved = await store.saveReview(f.review);
    expect((await store.getReview(saved.reviewId!, "testnet"))?.expired).toBe(
      true,
    );
    expect(await store.getReview(saved.reviewId!, "local")).toBeUndefined();
  });
  it("API returns tracking acceptance without claiming a ledger result", async () => {
    const { a, f } = attempt();
    const app = await createApp({
      store,
      providers: new Providers({}, {}),
      bundles: [f.bundle],
      origins: ["http://localhost:5173"],
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/exit/submit",
        headers: { "idempotency-key": "http-attempt-key-0001" },
        payload: {
          environment: a.environment,
          epoch: a.epoch,
          signedXdr: a.signedXdr,
          claimedHash: a.txHash,
          reviewId: null,
        },
      });
      expect(response.statusCode).toBe(202);
      expect(response.json().state).toBe("recorded");
      expect(await store.getAttempt("testnet", a.txHash)).toBeTruthy();
      const invalid = await app.inject({
        method: "POST",
        url: "/v1/exit/submit",
        payload: { signedXdr: "bad" },
      });
      expect(invalid.statusCode).toBe(400);
      const malformed = await app.inject({
        method: "POST",
        url: "/v1/exit/submit",
        headers: { "content-type": "application/json" },
        payload: "{broken",
      });
      expect(malformed.statusCode).toBe(400);
      const large = await app.inject({
        method: "POST",
        url: "/v1/exit/submit",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ data: "x".repeat(262144) }),
      });
      expect(large.statusCode).toBe(413);

      expect(invalid.body).not.toContain("stack");
    } finally {
      await app.close();
    }
  });
});

describe("route selection boundaries", () => {
  it("rejects an unknown route before contacting providers or preparing anything", async () => {
    const bundle = bundleSchema.parse(registry[0]);
    const app = await createApp({
      store,
      providers: new Providers({}, {}),
      bundles: [bundle],
      origins: [],
    });
    const owner = actualSetup[0]!.review.draft.owner;
    try {
      for (const request of [
        {
          method: "GET" as const,
          url: "/v1/accounts/" + owner + "?epoch=unregistered-route",
        },
        {
          method: "POST" as const,
          url: "/v1/exit/quote",
          payload: { owner, shares: "1", epoch: "unregistered-route" },
        },
        {
          method: "POST" as const,
          url: "/v1/setup/prepare",
          payload: {
            ...actualSetup[0]!.review.draft,
            epoch: "unregistered-route",
          },
        },
      ]) {
        const response = await app.inject(request);
        expect(response.statusCode).toBe(422);
        expect(response.json().code).toBe("UnsupportedDeployment");
      }
      expect((await pool.query("SELECT 1 FROM reviews")).rowCount).toBe(0);
      expect((await pool.query("SELECT 1 FROM setup_jobs")).rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });
  it("verifies a signed setup against its own epoch even when another route is first", async () => {
    const bundles = registry.map((b) => bundleSchema.parse(b)).reverse();
    const providers = new Providers({}, {});
    const service = new SetupService(store, providers, bundles);
    const actual = actualSetup.find((a) => a.review.draft.kind === "deposit")!;
    expect(
      await service.record(actual.signedXdr, actual.review as SetupReview),
    ).toBe(actual.hash);
    const row = (await pool.query("SELECT epoch FROM setup_jobs")).rows[0];
    expect(row.epoch).toBe(actual.review.epoch);
    const altered = structuredClone(actual.review) as SetupReview;
    altered.epoch = "unregistered-route";
    await expect(service.record(actual.signedXdr, altered)).rejects.toThrow(
      "UnsupportedDeployment",
    );
  });
});

describe("real PostgreSQL setup job durability", () => {
  it("commits encrypted exact setup bytes before submission and deduplicates concurrent records", async () => {
    const bundle = bundleSchema.parse(registry[0]),
      providers = new Providers(
        { testnet: ["https://soroban-testnet.stellar.org"] },
        { testnet: bundle.networkPassphrase },
      ),
      service = new SetupService(store, providers, bundle),
      a = actualSetup.find((a) => a.review.draft.kind === "deposit")!;
    const hashes = await Promise.all([
      service.record(a.signedXdr, a.review as SetupReview),
      service.record(a.signedXdr, a.review as SetupReview),
    ]);
    expect(hashes).toEqual([a.hash, a.hash]);
    const rows = (await pool.query("SELECT * FROM setup_jobs")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("recorded");
    expect(rows[0].encrypted.toString()).not.toContain(a.signedXdr);
    expect(store.unseal(rows[0].encrypted, "setup:" + a.hash)).toBe(
      a.signedXdr,
    );
    expect(() =>
      store.unseal(rows[0].encrypted, "setup:" + "00".repeat(32)),
    ).toThrow();
  });
  it("refuses a mutated setup job before any durable write", async () => {
    const bundle = bundleSchema.parse(registry[0]),
      providers = new Providers(
        { testnet: [] },
        { testnet: bundle.networkPassphrase },
      ),
      service = new SetupService(store, providers, bundle),
      a = structuredClone(
        actualSetup.find((a) => a.review.draft.kind === "deposit")!,
      );
    a.review.draft.amountsRaw[0] = "1";
    await expect(
      service.record(a.signedXdr, a.review as SetupReview),
    ).rejects.toThrow();
    expect((await pool.query("SELECT 1 FROM setup_jobs")).rowCount).toBe(0);
  });
});

describe("durable private withdrawal watches", () => {
  function service() {
    const b = sdkFixture().bundle;
    return { service: new WatchService(pool, new Providers({}, {}), [b]), b };
  }
  it("admits only the remaining capacity across concurrent database connections", async () => {
    const { service: s, b } = service();
    const input = {
      owner: sdkFixture().draft.intent.owner,
      epoch: b.epoch,
      kind: "exit" as const,
      sharesRaw: "100",
      minimumRaw: "1",
      movementBps: 50,
    };
    const seed = await s.create(input, randomBytes(32).toString("hex"));
    await pool.query(
      `INSERT INTO withdrawal_watches(id,capability_hash,owner,epoch,kind,shares_raw,minimum_raw,movement_bps,expires_at)
       SELECT gen_random_uuid(),capability_hash,owner,epoch,kind,shares_raw,minimum_raw,movement_bps,
         CASE WHEN n<=998 THEN now()+interval '1 hour' ELSE now()-interval '1 second' END
       FROM withdrawal_watches CROSS JOIN generate_series(1,1000) n WHERE id=$1`,
      [seed.id],
    );
    // Pause insertion after admission has been evaluated, so competing
    // statements cannot accidentally pass by running one after another.
    const blocker = await pool.connect();
    await blocker.query(`CREATE FUNCTION test_watch_gate() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_advisory_xact_lock(742815); RETURN NEW; END $$;
      CREATE TRIGGER test_watch_gate BEFORE INSERT ON withdrawal_watches
      FOR EACH ROW EXECUTE FUNCTION test_watch_gate()`);
    await blocker.query("SELECT pg_advisory_lock(742815)");
    const pending = Promise.allSettled(
      Array.from({ length: 3 }, () => s.create(input, randomBytes(32).toString("hex"))),
    );
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const waits = await blocker.query(
          "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()",
        );
        if (Number(waits.rows[0].count) === 3) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (attempt === 99) throw Error("Concurrent contenders did not reach admission");
      }
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(742815)");
      blocker.release();
    }
    const results = await pending;
    await pool.query("DROP TRIGGER test_watch_gate ON withdrawal_watches; DROP FUNCTION test_watch_gate()");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(2);
    for (const result of rejected) expect(result.reason.message).toBe("WatchCapacity");
    expect((await pool.query("SELECT count(*) FROM withdrawal_watches WHERE expires_at>now()" )).rows[0].count).toBe("1000");
    expect(await s.remove(seed.id, "incorrect-capability")).toBe(false);
    await pool.query("UPDATE withdrawal_watches SET expires_at=now()-interval '1 second' WHERE id=$1", [seed.id]);
    await expect(s.create(input, randomBytes(32).toString("hex"))).resolves.toHaveProperty("id");
  });
  it("isolates capability access, persists across instances and deletes observations", async () => {
    const { service: s, b } = service(),
      key = randomBytes(32).toString("hex");
    const { id } = await s.create(
      {
        owner: sdkFixture().draft.intent.owner,
        epoch: b.epoch,
        kind: "exit",
        sharesRaw: "100",
        minimumRaw: "1",
        movementBps: 50,
      },
      key,
    );
    expect(await s.read(id, randomBytes(32).toString("hex"))).toBeUndefined();
    expect((await service().service.read(id, key))?.watch.id).toBe(id);
    const stored = (
      await pool.query(
        "SELECT capability_hash FROM withdrawal_watches WHERE id=$1",
        [id],
      )
    ).rows[0];
    expect(stored.capability_hash).not.toBe(key);
    expect(await s.remove(id, randomBytes(32).toString("hex"))).toBe(false);
    expect(await s.remove(id, key)).toBe(true);
    expect(await s.read(id, key)).toBeUndefined();
  });
  it("leases once and emits once per real eligibility transition; unknown does not rearm", async () => {
    const { service: s, b } = service(),
      key = randomBytes(32).toString("hex");
    const { id } = await s.create(
      {
        owner: sdkFixture().draft.intent.owner,
        epoch: b.epoch,
        kind: "exit",
        sharesRaw: "100",
        minimumRaw: "1",
        movementBps: 50,
      },
      key,
    );
    const claims = (
      await Promise.all([s.claim(), service().service.claim()])
    ).filter(Boolean);
    expect(claims).toHaveLength(1);
    expect(
      await s.record(id, randomUUID(), {
        state: "met",
        checkedAt: new Date().toISOString(),
        reason: "FullFlowTested",
      }),
    ).toBe(false);
    const record = async (state: "met" | "unmet" | "unknown") => {
      await pool.query(
        "UPDATE withdrawal_watches SET next_check_at=now()-interval '1 second',lease_until=NULL WHERE id=$1",
        [id],
      );
      const row = await s.claim();
      expect(row.id).toBe(id);
      expect(
        await s.record(id, row.lease_token, {
          state,
          checkedAt: new Date().toISOString(),
          reason: state === "unknown" ? "ReadUnavailable" : "FullFlowTested",
        }),
      ).toBe(true);
    };
    await s.record(id, claims[0].lease_token, {
      state: "met",
      checkedAt: new Date().toISOString(),
      reason: "FullFlowTested",
    });
    await record("met");
    await record("unknown");
    await record("met");
    expect((await s.read(id, key))!.notifications).toHaveLength(1);
    await record("unmet");
    await record("met");
    const result = (await s.read(id, key))!;
    expect(result.notifications).toHaveLength(2);
    expect(await s.seen(id, key, result.notifications[0].id)).toBe(true);
    expect((await s.read(id, key))!.notifications[0].seen_at).toBeTruthy();
    expect(await s.remove(id, key)).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT count(*) FROM withdrawal_notifications WHERE watch_id=$1",
          [id],
        )
      ).rows[0].count,
    ).toBe("0");
  });
  it("recovers expired leases and excludes expired watches", async () => {
    const { service: s, b } = service(),
      key = randomBytes(32).toString("hex");
    const { id } = await s.create(
      {
        owner: sdkFixture().draft.intent.owner,
        epoch: b.epoch,
        kind: "exit",
        sharesRaw: "100",
        minimumRaw: "1",
        movementBps: 50,
      },
      key,
    );
    const old = await s.claim();
    await pool.query(
      "UPDATE withdrawal_watches SET lease_until=now()-interval '1 second' WHERE id=$1",
      [id],
    );
    const current = await service().service.claim();
    expect(current.lease_token).not.toBe(old.lease_token);
    expect(
      await s.record(id, old.lease_token, {
        state: "met",
        checkedAt: new Date().toISOString(),
        reason: "FullFlowTested",
      }),
    ).toBe(false);
    await pool.query(
      "UPDATE withdrawal_watches SET expires_at=now()-interval '1 second' WHERE id=$1",
      [id],
    );
    expect(await s.read(id, key)).toBeUndefined();
    expect(await s.claim()).toBeUndefined();
    await s.prune();
  });
  it("bounds nextPollMs, records condition-kind duration, and enforces controlled-clock expiry and upstream recovery", async () => {
    const b = sdkFixture().bundle;
    let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
    const metrics: Array<{ kind: string; outcome: string; durationMs: number }> = [];
    let quoteCall = 0;
    const providers = {
      run: async (_env: string, _fn: (s: unknown) => Promise<unknown>) => {
        quoteCall += 1;
        clock += 15;
        if (quoteCall === 1) {
          throw new Error("temporary upstream outage");
        }
        return {
          state: "met" as const,
          checkedAt: new Date(clock).toISOString(),
          reason: "FullFlowTested",
          ledger: 900,
          estimatedRaw: "100",
          minimumRaw: "1",
        };
      },
    } as unknown as Providers;
    const s = new WatchService(pool, providers, [b], {
      now: () => clock,
      onEvaluationMetric: (m) => metrics.push(m),
    });

    const keyA = randomBytes(32).toString("hex");
    const keyB = randomBytes(32).toString("hex");
    const input = {
      owner: sdkFixture().draft.intent.owner,
      epoch: b.epoch,
      kind: "exit" as const,
      sharesRaw: "100",
      minimumRaw: "1",
      movementBps: 50,
    };

    const watchA = await s.create(input, keyA);

    // #67 + #65: Cycle 1 fails upstream -> unknown, 0 notifications, bounded nextPollMs, metric omits capability/owner.
    expect(await s.run()).toBe(true);
    const readA1 = await s.read(watchA.id, keyA);
    expect(readA1?.watch.observation).toMatchObject({
      state: "unknown",
      reason: "ReadUnavailable",
    });
    expect(readA1?.notifications).toHaveLength(0);
    expect(readA1?.nextPollMs).toBeGreaterThanOrEqual(5_000);
    expect(readA1?.nextPollMs).toBeLessThanOrEqual(120_000);

    // #67: Advance 60s -> Cycle 2 succeeds -> 1 notification, no prior match fabricated.
    clock += 60_000;
    expect(await s.run()).toBe(true);
    const readA2 = await s.read(watchA.id, keyA);
    expect(readA2?.watch.observation).toMatchObject({
      state: "met",
      reason: "FullFlowTested",
    });
    expect(readA2?.notifications).toHaveLength(1);
    expect(metrics).toEqual([
      { kind: "exit", outcome: "unknown", durationMs: 15 },
      { kind: "exit", outcome: "met", durationMs: 15 },
    ]);
    const serializedMetrics = JSON.stringify({
      metrics,
      summary: s.getEvaluationMetrics(),
    });
    expect(serializedMetrics).not.toContain(keyA);
    expect(serializedMetrics).not.toContain(input.owner);

    // #64: Paused/far-future next_check_at remains bounded.
    const watchB = await s.create(input, keyB);
    await pool.query(
      "UPDATE withdrawal_watches SET next_check_at=$2::timestamptz WHERE id=$1",
      [watchB.id, new Date(clock + 86_400_000).toISOString()],
    );
    expect((await s.read(watchB.id, keyB))?.nextPollMs).toBe(120_000);

    // #66: Controlled clock at exact expiry boundary of watchA (before, at, after) with adjacent active watchB.
    const expiryA = new Date(watchA.expiresAt).getTime();
    clock = expiryA - 1;
    expect((await s.read(watchA.id, keyA))?.watch.id).toBe(watchA.id);
    expect((await s.read(watchB.id, keyB))?.watch.id).toBe(watchB.id);
    expect(await s.prune()).toBe(0);

    clock = expiryA;
    expect(await s.read(watchA.id, keyA)).toBeUndefined();
    expect((await s.read(watchB.id, keyB))?.watch.id).toBe(watchB.id);
    expect(await s.prune()).toBe(1);

    clock = expiryA + 500;
    expect(await s.read(watchA.id, keyA)).toBeUndefined();
    expect((await s.read(watchB.id, keyB))?.watch.id).toBe(watchB.id);
  });

it("claims only synthetic pending records from a mixed queue latency batch without user transaction bytes", async () => {
  const batch = buildSyntheticQueueBatch({
    seed: "integration-bench-v1",
    total: 40,
    pendingCount: 12,
  });
  const summary = await insertSyntheticQueueBatch(store, batch);
  expect(summary).toEqual({ inserted: 40, pending: 12, terminal: 28 });

  const workerId = randomUUID();
  const claimedHashes: string[] = [];
  const startNs = process.hrtime.bigint();
  while (true) {
    const claimed = await store.claim(workerId);
    if (!claimed) break;
    claimedHashes.push(claimed.tx_hash);
    expect(["recorded", "pending", "unknown"]).toContain(claimed.state);
    expect(claimed.encrypted).toBeTruthy();
    expect(
      store.unseal(
        claimed.encrypted!,
        `${claimed.environment}:${claimed.tx_hash}`,
      ),
    ).toMatch(/^synthetic-benchmark:integration-bench-v1:/);
  }
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

  expect(claimedHashes).toHaveLength(12);
  expect(new Set(claimedHashes).size).toBe(12);
  expect(elapsedMs).toBeGreaterThan(0);
});
  it("exposes read-only aggregate watch summary without identifiers, amounts, or capabilities", async () => {
    const { service: s, b } = service();
    const owner = sdkFixture().draft.intent.owner;
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    expect(await s.summary(now)).toEqual({
      total: 0,
      counts: { pending: 0, met: 0, unmet: 0, unknown: 0 },
      expired: 0,
      lastEvaluationAgeSeconds: null,
    });

    const ids = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const syntheticHashes = ids.map((_, idx) => `${idx}`.repeat(64));
    const activeExpiry = new Date(now.getTime() + 3600_000);
    const expiredExpiry = new Date(now.getTime() - 1000);
    const observations = [
      null,
      {
        state: "met",
        checkedAt: new Date(now.getTime() - 120_000).toISOString(),
        reason: "FullFlowTested",
        estimatedRaw: "999999",
      },
      {
        state: "unmet",
        checkedAt: new Date(now.getTime() - 30_000).toISOString(),
        reason: "BelowMinimum",
        estimatedRaw: "12345",
      },
      {
        state: "unknown",
        checkedAt: new Date(now.getTime() - 90_000).toISOString(),
        reason: "ReadUnavailable",
      },
      {
        state: "met",
        checkedAt: new Date(now.getTime() - 300_000).toISOString(),
        reason: "FullFlowTested",
      },
    ];
    for (let i = 0; i < ids.length; i++) {
      await pool.query(
        `INSERT INTO withdrawal_watches(id,capability_hash,owner,epoch,kind,shares_raw,minimum_raw,movement_bps,expires_at,observation)
         VALUES($1,$2,$3,$4,'exit','777777','555555',50,$5,$6)`,
        [
          ids[i],
          syntheticHashes[i],
          owner,
          b.epoch,
          i === 4 ? expiredExpiry : activeExpiry,
          observations[i],
        ],
      );
    }

    const summary = await s.summary(now);
    expect(summary).toEqual({
      total: 4,
      counts: { pending: 1, met: 1, unmet: 1, unknown: 1 },
      expired: 1,
      lastEvaluationAgeSeconds: 30,
    });
    const serialized = JSON.stringify(summary);
    for (const id of ids) expect(serialized).not.toContain(id);
    for (const h of syntheticHashes) expect(serialized).not.toContain(h);
    expect(serialized).not.toContain(owner);
    expect(serialized).not.toContain("777777");
    expect(serialized).not.toContain("555555");
    expect(serialized).not.toContain("999999");

    const app = await createApp({
      store,
      providers: new Providers({}, {}),
      bundles: [b],
      origins: ["http://localhost:5173"],
    });
    const res = await app.inject({ method: "GET", url: "/v1/watches/summary" });
    expect(res.statusCode).toBe(200);
    const httpBody = res.json();
    expect(httpBody.total).toBe(4);
    expect(httpBody.counts).toEqual({ pending: 1, met: 1, unmet: 1, unknown: 1 });
    expect(typeof httpBody.lastEvaluationAgeSeconds).toBe("number");
    await app.close();

    await s.prune();
    const afterPrune = await s.summary(now);
    expect(afterPrune.expired).toBe(0);
    expect(afterPrune.total).toBe(4);
  });
});

describe("aggregate queue depth", () => {
  it("counts lifecycle states without envelopes or identities", async () => {
    const { a } = attempt();
    await store.record(a, "synthetic-queue-depth-key");
    await pool.query(
      "INSERT INTO setup_jobs(tx_hash,owner,kind,epoch,signed_digest,state) VALUES($1,'synthetic-owner','deposit','synthetic','synthetic','unknown')",
      ["b".repeat(64)],
    );
    const depth = await store.queueDepth();
    expect(depth).toEqual({
      attempts: { recorded: 1, pending: 0, unknown: 0, succeeded: 0, failed: 0 },
      setupJobs: { recorded: 0, pending: 0, unknown: 1, succeeded: 0, failed: 0 },
    });
    const serialized = JSON.stringify(depth);
    for (const hidden of [
      a.signedXdr,
      a.txHash,
      a.review.draft.intent.owner,
      "synthetic-owner",
    ])
      expect(serialized).not.toContain(hidden);
  });
});
