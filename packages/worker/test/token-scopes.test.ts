/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listActions } from "@caseloop/core/actions/index";
import { scopeAllows } from "@caseloop/core/actions/dispatch";
import { SCOPE_PATTERN } from "@caseloop/core/actions/scopes";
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
  headers: Record<string, string>,
): Promise<Response> {
  return postJson(`/api/actions/${name}`, body, headers);
}

async function createToken(
  cookie: string,
  name: string,
  scopes?: string[],
): Promise<Response> {
  return action(
    "token.create",
    scopes === undefined ? { name } : { name, scopes },
    { cookie },
  );
}

const connectorCreateInput = {
  name: "catalog",
  type: "generic",
  endpoint: "https://example.com/search",
  authConfig: { type: "none", name: "x", value: "" },
  requestTpl: { method: "GET" },
  responseMap: { items: "$.items", fields: { item_id: "$.id" } },
};

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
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

describe("scopeAllows", () => {
  it("matches wildcard, namespace prefix and exact action names", () => {
    expect(scopeAllows(["*"], "case.create")).toBe(true);
    expect(scopeAllows(["case.*"], "case.list")).toBe(true);
    expect(scopeAllows(["case.*"], "case.create")).toBe(true);
    expect(scopeAllows(["case.list"], "case.list")).toBe(true);
    expect(scopeAllows(["case.*"], "connector.create")).toBe(false);
    expect(scopeAllows(["case.list"], "case.create")).toBe(false);
    expect(scopeAllows([], "case.list")).toBe(false);
  });
});

describe("token scopes", () => {
  it("scope ['case.*'] token: case.list ok, connector.create → 403 token_scope_denied", async () => {
    const cookie = await registerAndGetCookie();
    const created = (await (
      await createToken(cookie, "scoped", ["case.*"])
    ).json()) as CreatedToken;

    const listCases = await action("case.list", {}, bearer(created.token));
    expect(listCases.status).toBe(200);

    const createConnector = await action(
      "connector.create",
      connectorCreateInput,
      bearer(created.token),
    );
    expect(createConnector.status).toBe(403);
    expect(await createConnector.json()).toEqual({
      error: "token_scope_denied",
    });
  });

  it("legacy null-scope token allows everything", async () => {
    const cookie = await registerAndGetCookie();
    const response = await createToken(cookie, "legacy");
    expect(response.status).toBe(200);
    const created = (await response.json()) as CreatedToken;

    // Stored as NULL, which keeps the pre-scopes full-access semantics.
    const [row] = await db.select().from(apiTokens);
    expect(row.scopes).toBeNull();

    const createCase = await action(
      "case.create",
      { query: "legacy token can write" },
      bearer(created.token),
    );
    expect(createCase.status).toBe(200);
  });

  it("create with invalid scope string → 400 invalid_params; list echoes scopes", async () => {
    const cookie = await registerAndGetCookie();

    for (const scope of ["case.*.x", "9case.*", "case-list", ""]) {
      const invalid = await createToken(cookie, "bad", [scope]);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: "invalid_params" });
    }
    expect(await db.select().from(apiTokens)).toHaveLength(0);

    const scoped = await createToken(cookie, "scoped", ["case.*", "token.read"]);
    expect(scoped.status).toBe(200);
    const legacy = await createToken(cookie, "legacy");
    expect(legacy.status).toBe(200);

    const listResponse = await action("token.list", {}, { cookie });
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as Array<{
      name: string;
      scopes: string[];
    }>;
    expect(list.find((token) => token.name === "scoped")?.scopes).toEqual([
      "case.*",
      "token.read",
    ]);
    expect(list.find((token) => token.name === "legacy")?.scopes).toEqual(["*"]);
  });

  it("scope ['patrolTask.*'] token: patrolTask.list ok, case.list → 403 token_scope_denied", async () => {
    const cookie = await registerAndGetCookie();
    const response = await createToken(cookie, "patrol", ["patrolTask.*"]);
    expect(response.status).toBe(200);
    const created = (await response.json()) as CreatedToken;

    const listTasks = await action(
      "patrolTask.list",
      {},
      bearer(created.token),
    );
    expect(listTasks.status).toBe(200);

    const listCases = await action("case.list", {}, bearer(created.token));
    expect(listCases.status).toBe(403);
    expect(await listCases.json()).toEqual({ error: "token_scope_denied" });
  });
});

describe("scope grammar covers the action registry", () => {
  it("every registered action name matches SCOPE_PATTERN", () => {
    const names = listActions().map((actionDef) => actionDef.name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(SCOPE_PATTERN.test(name), name).toBe(true);
    }
  });

  it("accepts camelCase namespaces in both prefix and exact forms", () => {
    for (const scope of [
      "patrolTask.*",
      "patrolTask.list",
      "patrolQuery.*",
      "patrolHit.*",
      "llmProvider.*",
      "llmProvider.create",
    ]) {
      expect(SCOPE_PATTERN.test(scope), scope).toBe(true);
    }
  });
});
