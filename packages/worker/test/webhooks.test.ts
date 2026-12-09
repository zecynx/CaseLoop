/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  API_TOKEN_PREFIX,
  generateToken,
  hashApiToken,
} from "@caseloop/core/auth/token";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  apiTokens,
  attributions,
  auditLogs,
  caseEvents,
  cases,
  memberships,
  setupState,
  tenants,
  trustPolicies,
  users,
  type MembershipRole,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { sessionCookieOf } from "./helpers";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface CreatedToken {
  id: string;
  name: string;
  prefix: string;
  token: string;
}

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function report(body: unknown, headers: Record<string, string> = {}) {
  return postJson("/api/webhooks/report", body, headers);
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function registerAdmin(): Promise<string> {
  const response = await postJson("/api/auth/register", {
    name: "Admin",
    email: "admin@example.com",
    password,
  });
  expect(response.status).toBe(200);
  return sessionCookieOf(response);
}

async function createToken(cookie: string, name: string): Promise<CreatedToken> {
  const response = await postJson(
    "/api/actions/token.create",
    { name },
    { cookie },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as CreatedToken;
}

/**
 * A viewer cannot call token.create (permission), so seed the credential row
 * directly. requireAuth still resolves the real membership role on each call.
 */
async function seedTokenForRole(
  role: MembershipRole,
): Promise<{ token: string; tenantId: string; userId: string }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const token = `${API_TOKEN_PREFIX}${generateToken()}`;

  await db.insert(tenants).values({ id: tenantId, name: "Seeded team" });
  await db.insert(users).values({
    id: userId,
    email: `${userId}@example.com`,
    name: "Seeded user",
    passwordHash: "unused-seeded-hash",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role,
  });
  await db.insert(apiTokens).values({
    id: crypto.randomUUID(),
    tenantId,
    userId,
    name: `${role} token`,
    scopes: null,
    prefix: token.slice(0, 10),
    tokenHash: await hashApiToken(token),
  });

  return { token, tenantId, userId };
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  // Child rows first, then parents; setup_state resets bootstrap.
  await db.delete(auditLogs);
  await db.delete(trustPolicies);
  await db.delete(caseEvents);
  await db.delete(attributions);
  await db.delete(cases);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("webhook report", () => {
  it("bearer token creates case with source webhook and returns 201", async () => {
    const cookie = await registerAdmin();
    const created = await createToken(cookie, "webhook");

    const response = await report(
      {
        query: "  refund policy missing  ",
        description: "Synthetic monitor saw an empty result page",
        severity: "high",
      },
      bearer(created.token),
    );
    expect(response.status).toBe(201);

    const body = (await response.json()) as {
      caseId: string;
      deduped?: boolean;
    };
    expect(body).toMatchObject({ caseId: expect.any(String) });
    expect(body.deduped).toBeUndefined();

    const [row] = await db.select().from(cases).where(eq(cases.id, body.caseId));
    expect(row).toMatchObject({
      tenantId: expect.any(String),
      query: "refund policy missing",
      description: "Synthetic monitor saw an empty result page",
      severity: "high",
      source: "webhook",
      status: "new",
    });
  });

  it("no token → 401; invalid json body → 400 invalid_params", async () => {
    const unauthorized = await report({ query: "no credentials" });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ error: "unauthorized" });

    const cookie = await registerAdmin();
    const created = await createToken(cookie, "webhook");

    const malformed = await report("{not valid json", bearer(created.token));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_params" });

    const invalidShape = await report({ query: "" }, bearer(created.token));
    expect(invalidShape.status).toBe(400);
    expect(await invalidShape.json()).toMatchObject({
      error: "invalid_params",
    });

    expect(await db.select().from(cases)).toHaveLength(0);
  });

  it("viewer-role token → 403 forbidden (case.create permission)", async () => {
    const { token } = await seedTokenForRole("viewer");

    const response = await report({ query: "viewer cannot report" }, bearer(token));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });

    expect(await db.select().from(cases)).toHaveLength(0);
  });
});
