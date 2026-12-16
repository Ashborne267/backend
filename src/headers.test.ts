import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import type { Providers } from "./providers.js";
import type { Store } from "./store.js";

const EXPECTED_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};

function makeApp(dbHealthy = true) {
  const store = {
    pool: {
      query: vi.fn(async () => {
        if (!dbHealthy) throw new Error("db down");
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }),
    },
  } as unknown as Store;
  const providers = {} as unknown as Providers;
  return createApp({
    store,
    providers,
    bundles: [],
    origins: ["http://127.0.0.1:3000"],
  });
}

it("applies consistent crawler and referrer headers on health, OpenAPI, ordinary JSON and error responses", async () => {
  const app = await makeApp(true);
  try {
    for (const req of [
      { method: "GET" as const, url: "/v1/health", status: 200 },
      { method: "GET" as const, url: "/v1/openapi.json", status: 200 },
      { method: "GET" as const, url: "/v1/environments", status: 200 },
      { method: "GET" as const, url: "/v1/does-not-exist", status: 404 },
    ]) {
      const res = await app.inject({ method: req.method, url: req.url });
      expect(res.statusCode).toBe(req.status);
      for (const [header, value] of Object.entries(EXPECTED_HEADERS)) {
        expect(res.headers[header], `${req.url} ${header}`).toBe(value);
      }
    }
  } finally {
    await app.close();
  }
});

it("keeps crawler and referrer headers on degraded 503 health responses", async () => {
  const app = await makeApp(false);
  try {
    const res = await app.inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "unavailable" });
    for (const [header, value] of Object.entries(EXPECTED_HEADERS)) {
      expect(res.headers[header]).toBe(value);
    }
  } finally {
    await app.close();
  }
});

it("ships public/robots.txt disallowing all crawlers", async () => {
  const robots = await readFile(
    new URL("../public/robots.txt", import.meta.url),
    "utf8",
  );
  expect(robots.trim()).toBe("User-agent: *\nDisallow: /");
});
