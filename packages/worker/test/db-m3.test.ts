/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../src/adapters/cloudflare/db";
import { apiTokens, trustPolicies } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("m3 schema", () => {
  it("trust_policies composite pk rejects duplicate (tenant, action)", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();

    await db.insert(trustPolicies).values({
      tenantId,
      action: "case.create",
      trust: "auto",
    });

    await expect(
      db.insert(trustPolicies).values({
        tenantId,
        action: "case.create",
        trust: "confirm",
      }),
    ).rejects.toThrow();

    // Same action under another tenant must coexist.
    const otherTenantId = crypto.randomUUID();
    await db.insert(trustPolicies).values({
      tenantId: otherTenantId,
      action: "case.create",
      trust: "confirm",
    });

    const rows = await db
      .select()
      .from(trustPolicies)
      .where(eq(trustPolicies.action, "case.create"));
    expect(
      rows.map((row) => ({ tenantId: row.tenantId, trust: row.trust })),
    ).toEqual(
      expect.arrayContaining([
        { tenantId, trust: "auto" },
        { tenantId: otherTenantId, trust: "confirm" },
      ]),
    );
  });

  it("api_tokens.scopes defaults to null and roundtrips json array", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    const withoutScopesId = crypto.randomUUID();
    await db.insert(apiTokens).values({
      id: withoutScopesId,
      tenantId,
      userId,
      name: "legacy token",
      prefix: "cl_live_legacy",
      tokenHash: crypto.randomUUID(),
    });

    const [withoutScopes] = await db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, withoutScopesId));
    expect(withoutScopes.scopes).toBeNull();

    const withScopesId = crypto.randomUUID();
    const scopes = JSON.stringify(["case.*", "token.read"]);
    await db.insert(apiTokens).values({
      id: withScopesId,
      tenantId,
      userId,
      name: "scoped token",
      prefix: "cl_live_scoped",
      tokenHash: crypto.randomUUID(),
      scopes,
    });

    const [withScopes] = await db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, withScopesId));
    expect(withScopes.scopes).toBe(scopes);
    expect(JSON.parse(withScopes.scopes ?? "")).toEqual([
      "case.*",
      "token.read",
    ]);
  });
});
