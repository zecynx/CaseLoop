/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashApiToken } from "../src/auth/crypto";
import { createDb } from "../src/db/client";
import {
  apiTokens,
  auditLogs,
  memberships,
  setupState,
  tenants,
  users,
} from "../src/db/schema";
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
    body: JSON.stringify(body),
  });
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function registerAndGetCookie(): Promise<string> {
  const response = await postJson("/api/auth/register", {
    name: "A",
    email: "a@example.com",
    password,
  });
  expect(response.status).toBe(200);
  return sessionCookieOf(response);
}

function action(
  name: string,
  body: unknown,
  cookie: string,
): Promise<Response> {
  return postJson(`/api/actions/${name}`, body, { cookie });
}

async function createToken(
  cookie: string,
  name = "cli",
): Promise<CreatedToken> {
  const response = await action("token.create", { name }, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as CreatedToken;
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
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("token actions via HTTP bridge", () => {
  it("create returns plaintext once; list shows prefix only; auth with token works", async () => {
    const cookie = await registerAndGetCookie();

    const created = await createToken(cookie);
    expect(created).toMatchObject({ name: "cli", id: expect.any(String) });
    expect(created.token).toMatch(/^cl_[0-9a-f]{64}$/);
    expect(created.prefix).toBe(created.token.slice(0, 10));

    // Plaintext must never be stored: only its SHA-256 hex digest.
    const [row] = await db.select().from(apiTokens);
    expect(row.id).toBe(created.id);
    expect(row.tokenHash).toBe(await hashApiToken(created.token));
    expect(row.prefix).toBe(created.prefix);
    expect(row.tokenHash).not.toContain(created.token);

    const listResponse = await action("token.list", {}, cookie);
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: created.id,
      name: "cli",
      prefix: created.prefix,
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(list[0]).not.toHaveProperty("token");
    expect(typeof list[0].createdAt).toBe("string");

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: bearer(created.token),
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ role: "tenant_admin" });
  });

  it("issued token matches the MCP validator regex ^cl_[0-9a-f]{64}$", async () => {
    const cookie = await registerAndGetCookie();
    const created = await createToken(cookie);

    // Must stay in sync with TOKEN_PATTERN in packages/mcp/src/config.ts:
    // a token minted here has to be accepted end-to-end by the MCP client.
    const mcpTokenPattern = /^cl_[0-9a-f]{64}$/;
    expect(created.token.startsWith("cl_")).toBe(true);
    expect(created.token).toMatch(mcpTokenPattern);
  });

  it("token credential calling token.create → 403 session_required", async () => {
    const cookie = await registerAndGetCookie();
    const created = await createToken(cookie);

    const response = await postJson(
      "/api/actions/token.create",
      { name: "from-token" },
      bearer(created.token),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "session_required" });

    // Nothing was created by the rejected call.
    expect(await db.select().from(apiTokens)).toHaveLength(1);
  });

  it("revoke is idempotent-safe: second revoke → 404 not_found; cross-tenant id → 404", async () => {
    const cookie = await registerAndGetCookie();
    const created = await createToken(cookie);

    const revoked = await action("token.revoke", { id: created.id }, cookie);
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ ok: true });

    const listResponse = await action("token.list", {}, cookie);
    const list = (await listResponse.json()) as Array<{
      id: string;
      revokedAt: string | null;
    }>;
    expect(list.find((token) => token.id === created.id)?.revokedAt).not.toBeNull();

    const again = await action("token.revoke", { id: created.id }, cookie);
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "not_found" });

    // A token owned by another tenant is indistinguishable from a missing id.
    const foreignId = crypto.randomUUID();
    await db.insert(apiTokens).values({
      id: foreignId,
      tenantId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      name: "foreign",
      prefix: "cl_foreign",
      tokenHash: await hashApiToken(`cl_${"b".repeat(64)}`),
    });

    const cross = await action("token.revoke", { id: foreignId }, cookie);
    expect(cross.status).toBe(404);
    expect(await cross.json()).toEqual({ error: "not_found" });

    const [foreign] = await db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, foreignId));
    expect(foreign.revokedAt).toBeNull();
  });

  it("21st token → 429 token_limit", async () => {
    const cookie = await registerAndGetCookie();

    for (let index = 0; index < 20; index += 1) {
      const response = await action(
        "token.create",
        { name: `token-${index}` },
        cookie,
      );
      expect(response.status).toBe(200);
    }
    expect(await db.select().from(apiTokens)).toHaveLength(20);

    const overflow = await action(
      "token.create",
      { name: "one-too-many" },
      cookie,
    );
    expect(overflow.status).toBe(429);
    expect(await overflow.json()).toEqual({ error: "token_limit" });
    expect(await db.select().from(apiTokens)).toHaveLength(20);
  });

  it("malformed JSON body → 400 invalid_params, not 500", async () => {
    const cookie = await registerAndGetCookie();

    const response = await SELF.fetch(
      "https://example.com/api/actions/token.list",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: "this is not json",
      },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_params" });
  });

  it("unknown action → 404 unknown_action; bad input → 400 invalid_params", async () => {
    const cookie = await registerAndGetCookie();

    const unknown = await action("nope", {}, cookie);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "unknown_action" });

    const missingName = await action("token.create", {}, cookie);
    expect(missingName.status).toBe(400);
    const body = (await missingName.json()) as {
      error?: string;
      issues?: unknown;
    };
    expect(body.error).toBe("invalid_params");
    expect(body.issues).toBeInstanceOf(Array);

    const tooLong = await action(
      "token.create",
      { name: "x".repeat(65) },
      cookie,
    );
    expect(tooLong.status).toBe(400);
  });
});
