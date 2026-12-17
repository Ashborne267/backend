import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleSchema } from "@mierkhat/sdk";
import {
  createApp,
  healthDiagnosticsChannel,
  type HealthDiagnosticsEvent,
} from "./app.js";
import type { Providers } from "./providers.js";
import type { Store } from "./store.js";

const bundles = (
  JSON.parse(
    readFileSync(new URL("../sdk/deployments/index.json", import.meta.url), "utf8"),
  ) as unknown[]
).map((v) => bundleSchema.parse(v));

function makeTestApp(queryImpl: () => Promise<unknown>) {
  const store = {
    pool: { query: vi.fn(queryImpl) },
  } as unknown as Store;
  const providers = {} as Providers;
  return createApp({
    store,
    providers,
    bundles,
    origins: ["http://localhost:5173"],
  });
}

describe("readiness diagnostics channel", () => {
  const subscriptions: Array<(message: unknown) => void> = [];

  afterEach(() => {
    for (const handler of subscriptions.splice(0)) {
      healthDiagnosticsChannel.unsubscribe(handler);
    }
  });

  it("reports normal readiness dependency duration separately from request overhead and keeps unaffected routes unchanged", async () => {
    const events: HealthDiagnosticsEvent[] = [];
    const onHealth = (message: unknown) => {
      events.push(message as HealthDiagnosticsEvent);
    };
    subscriptions.push(onHealth);
    healthDiagnosticsChannel.subscribe(onHealth);

    const app = await makeTestApp(async () => ({ rows: [{ "?column?": 1 }] }));
    try {
      const envResponse = await app.inject({
        method: "GET",
        url: "/v1/environments",
      });
      expect(envResponse.statusCode).toBe(200);
      expect(envResponse.headers["cache-control"]).toBe("no-store");
      expect(envResponse.headers["x-content-type-options"]).toBe("nosniff");
      const envBody = envResponse.json();
      expect(Array.isArray(envBody)).toBe(true);
      expect(envBody.length).toBeGreaterThan(0);
      expect(events).toHaveLength(0);

      const healthResponse = await app.inject({
        method: "GET",
        url: "/v1/health",
      });
      expect(healthResponse.statusCode).toBe(200);
      expect(healthResponse.json()).toEqual({
        status: "ready",
        enabledDeployments: envBody.length,
      });

      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.route).toBe("/v1/health");
      expect(event.statusCode).toBe(200);
      expect(event.status).toBe("ready");
      expect(event.dependencyDurationMs).toBeGreaterThanOrEqual(0);
      expect(event.overheadDurationMs).toBeGreaterThanOrEqual(0);
      expect(event.totalDurationMs).toBeGreaterThanOrEqual(
        event.dependencyDurationMs,
      );
      expect(event.error).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("keeps a database timeout visibly distinct from normal response overhead", async () => {
    const events: HealthDiagnosticsEvent[] = [];
    const onHealth = (message: unknown) => {
      events.push(message as HealthDiagnosticsEvent);
    };
    subscriptions.push(onHealth);
    healthDiagnosticsChannel.subscribe(onHealth);

    const app = await makeTestApp(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("Query read timeout")), 50);
        }),
    );
    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/health",
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ status: "unavailable" });

      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.route).toBe("/v1/health");
      expect(event.statusCode).toBe(503);
      expect(event.status).toBe("unavailable");
      expect(event.error).toBe("Query read timeout");
      expect(event.dependencyDurationMs).toBeGreaterThanOrEqual(45);
      expect(event.overheadDurationMs).toBeLessThan(event.dependencyDurationMs);
      expect(event.totalDurationMs).toBeGreaterThanOrEqual(
        event.dependencyDurationMs,
      );
    } finally {
      await app.close();
    }
  });
});
