import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_ADMIN_USER_ID,
  DEMO_MEMBER_EMAIL,
  DEMO_MEMBER_USER_ID,
  DEMO_PASSWORD,
  DEMO_TENANT_ID,
} from "../src/demo/constants";
import { seedDemoBase } from "../src/demo/seed-base";
import {
  llmProviders,
  memberships,
  patrolQueries,
  playbooks,
  searchConnectors,
  setupState,
  tenants,
  users,
} from "../src/db/schema";
import { decryptCredential, loadCredentialKey } from "../src/security/credentials";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

describe("seedDemoBase", () => {
  it("is idempotent and seeds identity + demo config", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoBase(db, deps);

    expect(await db.select().from(tenants)).toHaveLength(1);
    expect(await db.select().from(users)).toHaveLength(5);
    expect(await db.select().from(memberships)).toHaveLength(5);
    expect(await db.select().from(setupState)).toHaveLength(1);
    expect(await db.select().from(searchConnectors)).toHaveLength(1);
    expect(await db.select().from(llmProviders)).toHaveLength(4);
    expect(await db.select().from(playbooks)).toHaveLength(1);
    expect(await db.select().from(patrolQueries)).toHaveLength(8);

    const [admin] = await db.select().from(users).where(eq(users.id, DEMO_ADMIN_USER_ID));
    expect(admin.email).toBe(DEMO_ADMIN_EMAIL);
    expect(await deps.passwords.verify(admin.passwordHash, DEMO_PASSWORD)).toBe(true);
    const [member] = await db.select().from(users).where(eq(users.id, DEMO_MEMBER_USER_ID));
    expect(member.email).toBe(DEMO_MEMBER_EMAIL);
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, DEMO_TENANT_ID));
    expect(tenant.name).toContain("星云商城");

    const key = await loadCredentialKey({ CREDENTIAL_KEY: deps.credentialKey });
    const [connector] = await db.select().from(searchConnectors);
    const auth = JSON.parse(await decryptCredential(key!, connector.authConfig));
    expect(auth).toEqual({ type: "none", name: "", value: "" });
    expect(connector.endpoint).toBe("https://demo.example.com/api/demo/search");
  });
});
