/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  apiTokens,
  auditLogs,
  memberships,
  setupState,
  tenants,
  users,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { registerAction } from "@caseloop/core/actions";
import { defineAction } from "@caseloop/core/actions/types";
import { sessionCookieOf } from "./helpers";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface ActionMeta {
  name: string;
  description: string;
  inputJsonSchema: {
    type?: string;
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  permission: unknown;
  trustDefault: "auto" | "confirm";
}

interface ActionMetaResponse {
  actions: ActionMeta[];
}

async function registerAndGetCookie(): Promise<string> {
  const response = await SELF.fetch("https://example.com/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Meta Tester",
      email: "meta@example.com",
      password,
    }),
  });
  expect(response.status).toBe(200);
  return sessionCookieOf(response);
}

function createToken(cookie: string): Promise<Response> {
  return SELF.fetch("https://example.com/api/actions/token.create", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "mcp" }),
  });
}

function getMeta(headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch("https://example.com/api/actions/meta", { headers });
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

describe("actions meta endpoint", () => {
  it("requires authentication", async () => {
    const response = await getMeta();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("returns the action catalog with json schemas to a session", async () => {
    const cookie = await registerAndGetCookie();
    const response = await getMeta({ cookie });
    expect(response.status).toBe(200);

    const { actions } = (await response.json()) as ActionMetaResponse;
    const names = actions.map((action) => action.name);
    expect(names).toEqual(
      expect.arrayContaining(["case.list", "case.get", "snapshot.list"]),
    );

    const caseList = actions.find((action) => action.name === "case.list");
    expect(caseList).toBeDefined();
    expect(caseList?.description).toBe(
      "List search bad cases in the current tenant.",
    );
    expect(caseList?.permission).toEqual({
      kind: "role",
      roles: ["tenant_admin", "member", "viewer"],
    });
    expect(caseList?.trustDefault).toBe("auto");
    expect(caseList?.inputJsonSchema.type).toBe("object");
    expect(caseList?.inputJsonSchema.properties?.status).toMatchObject({
      type: "string",
      enum: expect.arrayContaining(["new", "closed"]),
    });

    const caseGet = actions.find((action) => action.name === "case.get");
    expect(caseGet?.inputJsonSchema.required).toContain("id");
    expect(caseGet?.inputJsonSchema.properties?.id).toMatchObject({
      type: "string",
    });

    // Defaulted fields are optional on input.
    const caseCreate = actions.find((action) => action.name === "case.create");
    expect(caseCreate?.inputJsonSchema.required).toContain("query");
    expect(caseCreate?.inputJsonSchema.required ?? []).not.toContain("source");

    const stats = actions.find((action) => action.name === "case.statsByVariant");
    expect(stats?.inputJsonSchema.properties).toMatchObject({
      statuses: { type: "array" },
      openOnly: { type: "boolean" },
    });
    expect(stats?.permission).toEqual({
      kind: "role",
      roles: ["tenant_admin", "member", "viewer"],
    });

    // Internal action fields must never be exposed.
    expect(Object.keys(caseList ?? {}).sort()).toEqual([
      "description",
      "inputJsonSchema",
      "name",
      "permission",
      "trustDefault",
    ]);
  });

  it("is accessible with a bearer token", async () => {
    const cookie = await registerAndGetCookie();
    const created = await createToken(cookie);
    expect(created.status).toBe(200);
    const { token } = (await created.json()) as { token: string };

    const response = await getMeta({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);

    const { actions } = (await response.json()) as ActionMetaResponse;
    expect(actions.map((action) => action.name)).toContain("case.list");
  });

  it("skips an action whose input cannot be represented as JSON Schema", async () => {
    const cookie = await registerAndGetCookie();
    registerAction(
      defineAction({
        name: "meta.broken",
        description: "Custom types cannot be converted.",
        input: z.custom<unknown>(),
        permission: { kind: "public" },
        trustDefault: "auto",
        audit: { entity: "test" },
        handler: async () => ({ ok: true }),
      }),
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await getMeta({ cookie });
      expect(response.status).toBe(200);

      const { actions } = (await response.json()) as ActionMetaResponse;
      const names = actions.map((action) => action.name);
      expect(names).toContain("case.list");
      expect(names).not.toContain("meta.broken");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("meta.broken");
    } finally {
      warn.mockRestore();
    }
  });
});
