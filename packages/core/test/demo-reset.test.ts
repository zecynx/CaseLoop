import { describe, expect, it } from "vitest";
import { processAttributionMessage } from "../src/attribution/consumer";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "../src/demo/constants";
import { seedDemoData } from "../src/demo/seed";
import { attributionRuns, cases } from "../src/db/schema";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const KEY = "11".repeat(32);

function services(config: CoreServices["config"]): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: (() => { const m = new Map<string, string>(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; })(),
    passwords: createDemoPasswordHasher(),
    config,
    queues: {},
  };
}

async function login(app: ReturnType<typeof createApp>, email: string) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: DEMO_PASSWORD }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("POST /api/demo/reset", () => {
  it("returns 404 outside demo mode", async () => {
    const app = createApp(() => services({}));
    const res = await app.request("/api/demo/reset", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("fails closed without a credential key", async () => {
    const s = services({ demoMode: true, demoResetToken: "t", demoBaseUrl: "https://demo.example.com" });
    const app = createApp(() => s);
    const res = await app.request("/api/demo/reset", {
      method: "POST",
      headers: { authorization: "Bearer t" },
    });
    expect(res.status).toBe(503);
  });

  it("requires the configured bearer token and reseeds", async () => {
    const s = services({ demoMode: true, demoResetToken: "t", demoBaseUrl: "https://demo.example.com", credentialKey: KEY });
    await seedDemoData(s.db, { passwords: s.passwords, credentialKey: KEY, baseUrl: "https://demo.example.com" });
    const app = createApp(() => s);
    const cookie = await login(app, DEMO_ADMIN_EMAIL);

    expect((await app.request("/api/demo/reset", { method: "POST" })).status).toBe(401);
    expect((await app.request("/api/demo/reset", { method: "POST", headers: { authorization: "Bearer nope" } })).status).toBe(401);
    const ok = await app.request("/api/demo/reset", { method: "POST", headers: { authorization: "Bearer t" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect((await app.request("/api/auth/me", { headers: { cookie } })).status).toBe(200);
    expect(await s.db.select().from(cases)).toHaveLength(12);
  });

  it("acks a queued message whose case was removed by a reset", async () => {
    const { db } = createTestDatabase();
    await expect(
      processAttributionMessage(
        { db, services: {}, fetchFn: fetch },
        { caseId: "demo-case-deleted", tenantId: "demo-tenant" },
      ),
    ).resolves.toBeUndefined();
    expect(await db.select().from(attributionRuns)).toHaveLength(0);
  });
});
