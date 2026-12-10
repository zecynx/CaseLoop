import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "../src/demo/constants";
import { seedDemoData } from "../src/demo/seed";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const KEY = "11".repeat(32);

function services(demo: boolean): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: (() => { const m = new Map<string, string>(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; })(),
    passwords: createDemoPasswordHasher(),
    config: { demoMode: demo, credentialKey: KEY, demoBaseUrl: "https://demo.example.com" },
    queues: {},
  };
}

async function login(a: ReturnType<typeof createApp>) {
  const res = await a.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEMO_ADMIN_EMAIL, password: DEMO_PASSWORD }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("demo write guard", () => {
  it("blocks config actions but keeps the workflow open", async () => {
    const s = services(true);
    await seedDemoData(s.db, { passwords: s.passwords, credentialKey: KEY, baseUrl: "https://demo.example.com" });
    const a = createApp(() => s);
    const cookie = await login(a);
    const headers = { "content-type": "application/json", cookie };

    const blocked = await a.request("/api/actions/member.invite", {
      method: "POST", headers,
      body: JSON.stringify({ email: "x@example.com", role: "viewer" }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "demo_guarded" });

    const allowed = await a.request("/api/actions/case.create", {
      method: "POST", headers,
      body: JSON.stringify({ query: "演示新 case" }),
    });
    expect(allowed.status).toBe(200);
  });

  it("does not block when demo mode is off", async () => {
    const s = services(false);
    const a = createApp(() => s);
    const cookie = await (async () => {
      const reg = await a.request("/api/auth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "A", email: "a@example.com", password: "12345678" }),
      });
      return reg.headers.get("set-cookie")!.split(";")[0]!;
    })();
    const res = await a.request("/api/actions/trust.set", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ action: "case.create", trust: "confirm" }),
    });
    expect(res.status).toBe(200);
  });
});
