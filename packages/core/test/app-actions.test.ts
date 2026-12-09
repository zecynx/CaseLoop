import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type {
  CoreServices,
  PasswordHasher,
  SessionStore,
} from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function createMemoryStore(): SessionStore {
  const values = new Map<string, string>();
  return {
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

const hasher: PasswordHasher = {
  hash: async (password) => `hash:${password}`,
  verify: async (hash, password) => hash === `hash:${password}`,
};

function createServices(): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: createMemoryStore(),
    passwords: hasher,
    config: {},
    queues: {},
  };
}

async function register(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "A",
      email: "a@example.com",
      password: "12345678",
    }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

describe("action routes", () => {
  it("runs action RPC under both prefixes and rejects unknown actions", async () => {
    const services = createServices();
    const app = createApp(() => services);
    const cookie = await register(app);

    const created = await app.request("/api/actions/case.create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ query: "蓝牙耳机 延迟" }),
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };

    const v1Get = await app.request("/v1/actions/case.get", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ id: body.id }),
    });
    expect(v1Get.status).toBe(200);

    const unknown = await app.request("/v1/actions/nope", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: "{}",
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "unknown_action" });
  });

  it("serves the same 54-action catalog under /api and /v1", async () => {
    const services = createServices();
    const app = createApp(() => services);
    const cookie = await register(app);

    const apiMeta = await app.request("/api/actions/meta", {
      headers: { cookie },
    });
    const v1Meta = await app.request("/v1/actions/meta", {
      headers: { cookie },
    });
    expect(apiMeta.status).toBe(200);
    expect(v1Meta.status).toBe(200);

    const apiBody = (await apiMeta.json()) as { actions: unknown[] };
    const v1Body = (await v1Meta.json()) as { actions: unknown[] };
    expect(apiBody.actions).toHaveLength(54);
    expect(v1Body).toEqual(apiBody);
  });

  it("mounts audit and webhook routes under both prefixes", async () => {
    const app = createApp(() => createServices());

    for (const path of ["/api/audit-logs", "/v1/audit-logs"]) {
      const response = await app.request(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    for (const path of ["/api/webhooks/report", "/v1/webhooks/report"]) {
      const response = await app.request(path, { method: "POST" });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });
});
