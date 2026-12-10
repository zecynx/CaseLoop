import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function services(demo: boolean): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: { get: async () => null, put: async () => {}, delete: async () => {} },
    passwords: { hash: async (p) => `h:${p}`, verify: async () => true },
    config: { demoMode: demo },
    queues: {},
  };
}

describe("GET /api/demo/status", () => {
  it("returns demo:false when DEMO_MODE is unset", async () => {
    const app = createApp(() => services(false));
    const res = await app.request("/api/demo/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ demo: false });
  });

  it("returns the reset cron in demo mode under /api and /v1", async () => {
    const app = createApp(() => services(true));
    for (const path of ["/api/demo/status", "/v1/demo/status"]) {
      const res = await app.request(path);
      expect(await res.json()).toEqual({ demo: true, resetCron: "47 3 * * *" });
    }
  });
});
