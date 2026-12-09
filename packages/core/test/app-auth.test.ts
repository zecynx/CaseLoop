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

describe("auth routes", () => {
  it("registers, returns a session cookie, and reads /me", async () => {
    const services = createServices();
    const app = createApp(() => services);
    const registered = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "A",
        email: "a@example.com",
        password: "12345678",
      }),
    });
    expect(registered.status).toBe(200);
    const cookie = registered.headers.get("set-cookie")?.split(";")[0]!;
    expect(cookie).toContain("cl_session=");

    const me = await app.request("/v1/auth/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { email: "a@example.com" },
      tenant: { name: "A 的团队" },
    });
  });
});
