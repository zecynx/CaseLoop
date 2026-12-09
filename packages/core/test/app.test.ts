import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function fakeServices(): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: { get: async () => null, put: async () => {}, delete: async () => {} },
    passwords: { hash: async (p) => `hash:${p}`, verify: async () => true },
    config: {},
    queues: {},
  };
}

describe("createApp", () => {
  it("serves health under /api and /v1", async () => {
    const app = createApp(() => fakeServices());
    for (const path of ["/api/health", "/v1/health"]) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
  });

  it("returns 404 for unknown API paths", async () => {
    const app = createApp(() => fakeServices());
    expect((await app.request("/api/nope")).status).toBe(404);
    expect((await app.request("/v1/nope")).status).toBe(404);
  });
});
