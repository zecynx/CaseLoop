/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { findLlmProvider } from "@caseloop/core/actions/llm-provider";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import { auditLogs, llmProviders } from "@caseloop/core/db/schema";
import {
  decryptCredential,
  loadCredentialKey,
} from "@caseloop/core/crypto/credentials";
import type { ActionEnvironment } from "@caseloop/core/actions/types";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

// 64 hex characters: valid only as test key material and never asserted in a
// response or error.
const HEX_KEY = "0123456789abcdef".repeat(4);
const SECRET = "sk-test-llm-provider-secret";

const tenantA = "tenant-llm-a";
const tenantB = "tenant-llm-b";

interface LlmProviderDto {
  id: string;
  name: string;
  purpose: "patrol" | "attribution" | "description" | "regression";
  type: "openai_compat" | "workers_ai";
  baseUrl: string | null;
  model: string;
  hasApiKey: boolean;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function makeActor(
  tenantId: string,
  role: "tenant_admin" | "member" | "viewer" = "tenant_admin",
  userId = "user-1",
): Actor {
  return { type: "user", userId, tenantId, role, authMethod: "session", scopes: ["*"] };
}

function base(
  overrides: {
    env?: ActionEnvironment;
    fetchFn?: typeof fetch;
  } = {},
) {
  return {
    db,
    services: actionServices(overrides.env ?? { CREDENTIAL_KEY: HEX_KEY }),
    passwords: passwordHasher,
    fetchFn: overrides.fetchFn,
  };
}

function run(
  actor: Actor,
  name: string,
  input: unknown,
  overrides: {
    env?: ActionEnvironment;
    fetchFn?: typeof fetch;
  } = {},
): Promise<unknown> {
  return dispatchAction(base(overrides), actor, name, input);
}

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "Patrol judge",
    purpose: "patrol",
    type: "openai_compat",
    baseUrl: "https://api.example.com/v1",
    model: "gpt-4o-mini",
    apiKey: SECRET,
    ...overrides,
  };
}

async function createProvider(
  actor: Actor,
  overrides: Record<string, unknown> = {},
  deps: {
    env?: ActionEnvironment;
    fetchFn?: typeof fetch;
  } = {},
): Promise<LlmProviderDto> {
  return (await run(
    actor,
    "llmProvider.create",
    createInput(overrides),
    deps,
  )) as LlmProviderDto;
}

async function rowById(id: string) {
  const [row] = await db
    .select()
    .from(llmProviders)
    .where(eq(llmProviders.id, id));
  return row;
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): { fetchFn: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return impl(url, requestInit);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(llmProviders);
});

describe("llm provider actions", () => {
  it("accepts the regression purpose and resolves it by purpose", async () => {
    const created = await createProvider(makeActor(tenantA), {
      purpose: "regression",
    });

    expect(created.purpose).toBe("regression");
    const selected = await findLlmProvider(db, tenantA, "regression");
    expect(selected?.id).toBe(created.id);
  });

  it("create stores the encrypted api key; list returns hasApiKey only", async () => {
    const created = await createProvider(makeActor(tenantA));

    expect(created).toMatchObject({
      name: "Patrol judge",
      purpose: "patrol",
      type: "openai_compat",
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o-mini",
      hasApiKey: true,
      enabled: true,
    });
    expect(created.id).toEqual(expect.any(String));
    expect(created).not.toHaveProperty("apiKey");

    // The stored column is ciphertext only: prefix present, plaintext absent.
    const row = await rowById(created.id);
    expect(row?.apiKey?.startsWith("enc:v1:")).toBe(true);
    expect(row?.apiKey).not.toContain(SECRET);

    const listed = (await run(
      makeActor(tenantA, "viewer"),
      "llmProvider.list",
      {},
    )) as LlmProviderDto[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: created.id, hasApiKey: true });
    expect(listed[0]).not.toHaveProperty("apiKey");
    expect(JSON.stringify(listed)).not.toContain(SECRET);

    const audits = await db.select().from(auditLogs);
    const audit = audits.find((entry) => entry.action === "llmProvider.create");
    expect(audit).toBeDefined();
    expect(audit?.entity).toBe("llm_provider");
    expect(audit?.entityId).toBe(created.id);
    expect(audit?.detail).not.toContain(SECRET);
    expect(audit?.detail).toContain("[redacted]");
  });

  it("create accepts workers_ai without baseUrl or api key", async () => {
    const created = await createProvider(makeActor(tenantA), {
      type: "workers_ai",
      baseUrl: undefined,
      apiKey: undefined,
      model: "@cf/meta/llama-3.1-8b-instruct",
    });

    expect(created).toMatchObject({
      type: "workers_ai",
      baseUrl: null,
      hasApiKey: false,
    });
    const row = await rowById(created.id);
    expect(row?.apiKey).toBeNull();
  });

  it("openai_compat without baseUrl → 400 invalid_params", async () => {
    const actor = makeActor(tenantA);

    await expect(
      createProvider(actor, { baseUrl: undefined }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    expect(await db.select().from(llmProviders)).toHaveLength(0);

    // An update that switches the provider to openai_compat without supplying
    // (or already having) a baseUrl is rejected the same way.
    const workers = await createProvider(actor, {
      type: "workers_ai",
      baseUrl: undefined,
      apiKey: undefined,
    });
    await expect(
      run(actor, "llmProvider.update", {
        id: workers.id,
        type: "openai_compat",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    expect((await rowById(workers.id))?.type).toBe("workers_ai");
  });

  it("update replacing apiKey never decrypts the old ciphertext", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);

    // Simulate corrupt ciphertext (or a rotated CREDENTIAL_KEY).
    await db
      .update(llmProviders)
      .set({ apiKey: "not-ciphertext" })
      .where(eq(llmProviders.id, created.id));

    const replacement = "sk-replacement-value";
    const updated = (await run(actor, "llmProvider.update", {
      id: created.id,
      name: "Renamed judge",
      apiKey: replacement,
    })) as LlmProviderDto;

    expect(updated).toMatchObject({
      id: created.id,
      name: "Renamed judge",
      hasApiKey: true,
    });
    expect(updated).not.toHaveProperty("apiKey");

    const row = await rowById(created.id);
    if (row === undefined) throw new Error("updated row should exist");
    expect(row.apiKey).not.toBe("not-ciphertext");
    expect(row.apiKey?.startsWith("enc:v1:")).toBe(true);
    expect(row.apiKey).not.toContain(replacement);

    const key = await loadCredentialKey({ CREDENTIAL_KEY: HEX_KEY });
    if (key === null) throw new Error("test key should load");
    await expect(decryptCredential(key, row.apiKey as string)).resolves.toBe(
      replacement,
    );
  });

  it("update without a new apiKey keeps the stored credential untouched", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);
    const stored = (await rowById(created.id))?.apiKey;

    const updated = (await run(actor, "llmProvider.update", {
      id: created.id,
      model: "gpt-4o",
    })) as LlmProviderDto;

    expect(updated).toMatchObject({ id: created.id, model: "gpt-4o" });
    expect((await rowById(created.id))?.apiKey).toBe(stored);
  });

  it("fails closed without a usable CREDENTIAL_KEY", async () => {
    const actor = makeActor(tenantA);

    await expect(
      createProvider(actor, {}, { env: {} }),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
    expect(await db.select().from(llmProviders)).toHaveLength(0);

    const created = await createProvider(actor);
    await expect(
      run(
        actor,
        "llmProvider.update",
        { id: created.id, apiKey: "sk-next" },
        { env: {} },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });

    // Unlike connectors, the DTO never decrypts, so metadata edits need no
    // key at all.
    const renamed = (await run(
      actor,
      "llmProvider.update",
      { id: created.id, name: "Keyless rename" },
      { env: {} },
    )) as LlmProviderDto;
    expect(renamed.name).toBe("Keyless rename");

    // Testing a provider that has a stored key still requires the key.
    await expect(
      run(
        actor,
        "llmProvider.test",
        { id: created.id },
        { env: {} },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
  });

  it("test calls openai_compat with a minimal chat completion", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);

    const success = stubFetch(() =>
      jsonResponse({
        choices: [{ message: { role: "assistant", content: "ok" } }],
      }),
    );
    const result = await run(
      actor,
      "llmProvider.test",
      { id: created.id },
      { fetchFn: success.fetchFn },
    );

    expect(result).toEqual({ ok: true });
    expect(success.calls).toHaveLength(1);
    expect(success.calls[0].url).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    expect(success.calls[0].init.method).toBe("POST");
    const headers = success.calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${SECRET}`);
    const body = JSON.parse(String(success.calls[0].init.body)) as {
      model: string;
      max_tokens: number;
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.max_tokens).toBe(8);
    expect(body.messages.length).toBe(1);

    const audits = (await db.select().from(auditLogs)).filter(
      (entry) => entry.action === "llmProvider.test",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].entity).toBe("llm_provider");
    expect(audits[0].entityId).toBe(created.id);
  });

  it("test non-200 or network error → 502 llm_call_failed", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);

    const notOk = stubFetch(() => jsonResponse({ error: "nope" }, 401));
    await expect(
      run(
        actor,
        "llmProvider.test",
        { id: created.id },
        { fetchFn: notOk.fetchFn },
      ),
    ).rejects.toMatchObject({ status: 502, code: "llm_call_failed" });

    const network = stubFetch(() => {
      throw new Error(`connect ECONNREFUSED (key ${SECRET})`);
    });
    await expect(
      run(
        actor,
        "llmProvider.test",
        { id: created.id },
        { fetchFn: network.fetchFn },
      ),
    ).rejects.toMatchObject({ status: 502, code: "llm_call_failed" });

    // Failed attempts throw, so the dispatch pipeline (which audits only
    // completed actions) records no row for them.
    const testAudits = (await db.select().from(auditLogs)).filter(
      (entry) => entry.action === "llmProvider.test",
    );
    expect(testAudits).toHaveLength(0);
  });

  it("test invokes the injected fetch as a bare function, not a method (workerd Illegal invocation guard)", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);

    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ) {
      if (this !== undefined) {
        throw new TypeError(
          "Illegal invocation: function called with incorrect `this` reference.",
        );
      }
      calls.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "ok" } }],
        }),
      );
    } as unknown as typeof fetch;

    await expect(
      run(actor, "llmProvider.test", { id: created.id }, { fetchFn }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/v1/chat/completions");
  });

  it("test routes workers_ai through env.AI.run", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor, {
      type: "workers_ai",
      baseUrl: undefined,
      apiKey: undefined,
      model: "@cf/meta/llama-3.1-8b-instruct",
    });

    const calls: unknown[][] = [];
    const ai = {
      run: async (...args: unknown[]) => {
        calls.push(args);
        return { response: "ok" };
      },
    } as unknown as Ai;

    const result = await run(
      actor,
      "llmProvider.test",
      { id: created.id },
      { env: { AI: ai } },
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(calls[0][1]).toMatchObject({ max_tokens: 8 });

    // Missing binding fails the same way as an upstream error.
    await expect(
      run(
        actor,
        "llmProvider.test",
        { id: created.id },
        { env: {} },
      ),
    ).rejects.toMatchObject({ status: 502, code: "llm_call_failed" });
  });

  it("findLlmProvider selects the first enabled provider deterministically", async () => {
    const now = new Date(1_700_000_000_000);

    await db.insert(llmProviders).values([
      {
        id: "provider-b",
        tenantId: tenantA,
        name: "Later id",
        purpose: "patrol",
        type: "workers_ai",
        model: "model-b",
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "provider-a",
        tenantId: tenantA,
        name: "Earlier id",
        purpose: "patrol",
        type: "workers_ai",
        model: "model-a",
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "provider-disabled",
        tenantId: tenantA,
        name: "Disabled",
        purpose: "patrol",
        type: "workers_ai",
        model: "model-disabled",
        enabled: false,
        createdAt: new Date(now.getTime() - 1000),
        updatedAt: now,
      },
      {
        id: "provider-attribution",
        tenantId: tenantA,
        name: "Other purpose",
        purpose: "attribution",
        type: "workers_ai",
        model: "model-attribution",
        enabled: true,
        createdAt: new Date(now.getTime() - 2000),
        updatedAt: now,
      },
    ]);

    const selected = await findLlmProvider(db, tenantA, "patrol");
    expect(selected?.id).toBe("provider-a");

    // An earlier disabled provider never wins, and a foreign tenant sees none.
    expect(await findLlmProvider(db, tenantB, "patrol")).toBeUndefined();
    const attribution = await findLlmProvider(db, tenantA, "attribution");
    expect(attribution?.id).toBe("provider-attribution");
  });

  it("delete removes the row and audits the input id", async () => {
    const actor = makeActor(tenantA);
    const created = await createProvider(actor);

    await expect(
      run(actor, "llmProvider.delete", { id: created.id }),
    ).resolves.toEqual({ ok: true });
    expect(await rowById(created.id)).toBeUndefined();

    const deleteAudit = (await db.select().from(auditLogs)).find(
      (entry) => entry.action === "llmProvider.delete",
    );
    expect(deleteAudit?.entity).toBe("llm_provider");
    expect(deleteAudit?.entityId).toBe(created.id);

    await expect(
      run(actor, "llmProvider.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("is tenant scoped and admin-only except for list", async () => {
    const adminA = makeActor(tenantA, "tenant_admin");
    const memberA = makeActor(tenantA, "member");
    const viewerA = makeActor(tenantA, "viewer");
    const adminB = makeActor(tenantB, "tenant_admin");
    const created = await createProvider(adminA);

    await expect(createProvider(memberA)).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    await expect(
      run(memberA, "llmProvider.update", { id: created.id, name: "nope" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(memberA, "llmProvider.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(memberA, "llmProvider.test", { id: created.id }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // List is available to every role.
    expect(
      (await run(viewerA, "llmProvider.list", {})) as LlmProviderDto[],
    ).toHaveLength(1);

    // Foreign tenant ids are indistinguishable from missing ids.
    expect(
      (await run(adminB, "llmProvider.list", {})) as LlmProviderDto[],
    ).toHaveLength(0);
    await expect(
      run(adminB, "llmProvider.update", { id: created.id, name: "nope" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(adminB, "llmProvider.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(adminB, "llmProvider.test", { id: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(await rowById(created.id)).toBeDefined();
  });
});
