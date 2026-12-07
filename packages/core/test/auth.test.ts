import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { bootstrapTenant } from "../src/auth/bootstrap";
import {
  createSession,
  destroySession,
  readSession,
  readSessionWithRenewal,
} from "../src/auth/session";
import { generateToken, hashApiToken } from "../src/auth/token";
import { memberships, setupState, tenants, users } from "../src/db/schema";
import type { PasswordHasher, SessionStore } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const hasher: PasswordHasher = {
  hash: async (password) => `hash:${password}`,
  verify: async (hash, password) => hash === `hash:${password}`,
};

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

const input = {
  name: "A",
  email: "A@Example.com",
  password: "pw123456",
};

describe("core auth", () => {
  it("bootstraps tenant, admin user, membership, and sentinel atomically", async () => {
    const { db } = createTestDatabase();

    const result = await bootstrapTenant(db, input, hasher);

    const [tenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, result.tenantId));
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, result.userId));
    const [membership] = await db
      .select()
      .from(memberships)
      .where(eq(memberships.userId, result.userId));

    expect(tenant.name).toBe("A 的团队");
    expect(user.email).toBe("a@example.com");
    expect(user.passwordHash).toBe("hash:pw123456");
    expect(membership.role).toBe("tenant_admin");
    expect(await db.select().from(setupState)).toHaveLength(1);
  });

  it("rejects a second bootstrap and rolls back its writes", async () => {
    const { db } = createTestDatabase();
    await bootstrapTenant(db, input, hasher);

    await expect(
      bootstrapTenant(
        db,
        { name: "B", email: "b@example.com", password: "pw" },
        hasher,
      ),
    ).rejects.toMatchObject({ status: 409, code: "bootstrap_conflict" });

    expect(await db.select().from(tenants)).toHaveLength(1);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await db.select().from(memberships)).toHaveLength(1);
  });

  it("round-trips, renews once, and destroys a session", async () => {
    const store = createMemoryStore();
    const token = await createSession(store, {
      userId: "u1",
      tenantId: "t1",
    });

    const session = await readSession(store, token);
    expect(session?.userId).toBe("u1");
    expect(session?.tenantId).toBe("t1");

    expect(await readSessionWithRenewal(store, token)).toMatchObject({
      renewed: true,
    });
    expect(await readSessionWithRenewal(store, token)).toMatchObject({
      renewed: false,
    });

    await destroySession(store, token);
    expect(await readSession(store, token)).toBeNull();
  });

  it("generates 64-hex tokens and deterministic SHA-256 hashes", async () => {
    const token = generateToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(token)).toBe(await hashApiToken(token));
    expect(await hashApiToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
