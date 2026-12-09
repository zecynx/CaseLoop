/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  auditLogs,
  apiTokens,
  memberships,
  setupState,
  tenants,
  users,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { sessionCookieOf } from "./helpers";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

function postJson(path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as Parameters<typeof applyD1Migrations>[1],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("versioned API", () => {
  it("serves the same meta under /api and /v1", async () => {
    const cookie = await registerAndGetCookie();
    const api = await SELF.fetch("https://example.com/api/actions/meta", {
      headers: { cookie },
    });
    const v1 = await SELF.fetch("https://example.com/v1/actions/meta", {
      headers: { cookie },
    });

    expect(api.status).toBe(200);
    expect(v1.status).toBe(200);
    const apiBody = (await api.json()) as { actions: unknown[] };
    const v1Body = (await v1.json()) as { actions: unknown[] };
    expect(v1Body).toEqual(apiBody);
    expect(v1Body.actions).toHaveLength(53);
  });

  it("keeps unknown /v1 paths as a JSON 404", async () => {
    const response = await SELF.fetch("https://example.com/v1/nope");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});
