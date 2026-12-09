/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { decryptAuthConfig } from "@caseloop/core/actions/connector";
import { createDb } from "../src/adapters/cloudflare/db";
import type { DrizzleDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import { auditLogs, searchConnectors } from "@caseloop/core/db/schema";
import type { NormalizedItem } from "@caseloop/core/connector/rest";
import {
  encryptCredential,
  loadCredentialKey,
} from "@caseloop/core/crypto/credentials";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

// 64 hex characters: valid only as test key material and never asserted in a
// response or error.
const HEX_KEY = "0123456789abcdef".repeat(4);
const SECRET = "top-secret-api-key";

const tenantA = "tenant-connectors-a";
const tenantB = "tenant-connectors-b";

const MASKED = "••••";

type ConnectorType = "generic" | "elasticsearch" | "solr";

interface AuthConfig {
  type: "none" | "header" | "query";
  name: string;
  value: string;
}

interface ConnectorDto {
  id: string;
  name: string;
  type: ConnectorType;
  endpoint: string;
  authConfig: AuthConfig;
  requestTpl: {
    method: "GET" | "POST";
    path: string;
    headers: Record<string, string>;
    queryParams: Record<string, string>;
    body: string | null;
  };
  responseMap: {
    items: string;
    fields: {
      item_id: string;
      title?: string;
      category?: string;
      imageUrl?: string;
      price?: string;
      attrs?: Record<string, string>;
    };
  };
  createdAt: Date;
  updatedAt: Date;
}

interface ConnectorTestResult {
  ok: boolean;
  itemCount?: number;
  sample?: NormalizedItem[];
  error?: { code: string; message: string };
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
    env?: { CREDENTIAL_KEY?: string };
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
    env?: { CREDENTIAL_KEY?: string };
    fetchFn?: typeof fetch;
  } = {},
): Promise<unknown> {
  return dispatchAction(base(overrides), actor, name, input);
}

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "Primary search",
    type: "generic",
    endpoint: "https://search.example.com",
    authConfig: { type: "header", name: "X-API-Key", value: SECRET },
    requestTpl: {
      method: "GET",
      path: "/search",
      headers: {},
      queryParams: { q: "{{query}}", size: "{{size}}" },
      body: null,
    },
    responseMap: {
      items: "$.items",
      fields: { item_id: "$.id", title: "$.title" },
    },
    ...overrides,
  };
}

async function createConnector(
  actor: Actor,
  overrides: Record<string, unknown> = {},
  deps: {
    env?: { CREDENTIAL_KEY?: string };
    fetchFn?: typeof fetch;
  } = {},
): Promise<ConnectorDto> {
  return (await run(
    actor,
    "connector.create",
    createInput(overrides),
    deps,
  )) as ConnectorDto;
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): { fetchFn: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    return impl(url, init ?? {});
  }) as typeof fetch;
  return { fetchFn, urls };
}

async function rowById(id: string) {
  const [row] = await db
    .select()
    .from(searchConnectors)
    .where(eq(searchConnectors.id, id));
  return row;
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(searchConnectors);
});

describe("connector actions", () => {
  it("create stores encrypted auth; list returns masked bullets only", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);

    expect(created).toMatchObject({
      name: "Primary search",
      type: "generic",
      endpoint: "https://search.example.com",
      authConfig: { type: "header", name: "X-API-Key", value: MASKED },
      requestTpl: { method: "GET", queryParams: { q: "{{query}}" } },
      responseMap: { items: "$.items" },
    });
    expect(created.id).toEqual(expect.any(String));

    // The stored column is ciphertext only: prefix present, plaintext absent.
    const row = await rowById(created.id);
    expect(row).toBeDefined();
    expect(row?.authConfig.startsWith("enc:v1:")).toBe(true);
    expect(row?.authConfig).not.toContain(SECRET);

    // list decrypts only enough to mask: the bullet never becomes plaintext.
    const listed = (await run(
      makeActor(tenantA, "viewer"),
      "connector.list",
      {},
    )) as ConnectorDto[];
    expect(listed).toHaveLength(1);
    expect(listed[0].authConfig).toEqual({
      type: "header",
      name: "X-API-Key",
      value: MASKED,
    });
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(JSON.stringify(listed)).not.toContain(row?.authConfig.slice(0, 20));

    // Audit detail must not carry the plaintext credential either.
    const audits = await db.select().from(auditLogs);
    const audit = audits.find((entry) => entry.action === "connector.create");
    expect(audit).toBeDefined();
    expect(audit?.entity).toBe("connector");
    expect(audit?.detail).not.toContain(SECRET);
    expect(audit?.detail).toContain("[redacted]");
  });

  it("create without CREDENTIAL_KEY (or a malformed key) → 503 encryption_not_configured", async () => {
    const actor = makeActor(tenantA);

    await expect(
      createConnector(actor, {}, { env: {} }),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
    await expect(
      createConnector(actor, {}, { env: { CREDENTIAL_KEY: "not-a-key" } }),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
    expect(await db.select().from(searchConnectors)).toHaveLength(0);

    // update is also a write and stays fail-closed even without authConfig.
    const created = await createConnector(actor);
    await expect(
      run(
        actor,
        "connector.update",
        { id: created.id, name: "renamed" },
        { env: {} },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
    expect((await rowById(created.id))?.name).toBe("Primary search");
  });

  it("test with fake fetch returns sample; secret never leaks in error message", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const member = makeActor(tenantA, "member");
    // Query auth puts the secret in the URL, so a fetch error message can be
    // made to echo it: the connector layer must scrub it.
    const created = await createConnector(admin, {
      authConfig: { type: "query", name: "api_key", value: SECRET },
    });

    const items = Array.from({ length: 6 }, (_, index) => ({
      id: `item-${index}`,
      title: `Product ${index}`,
    }));
    const success = stubFetch(() => jsonResponse({ items }));
    const result = (await run(
      member,
      "connector.test",
      { id: created.id, query: "phone" },
      { fetchFn: success.fetchFn },
    )) as ConnectorTestResult;

    expect(result.ok).toBe(true);
    expect(result.itemCount).toBe(5);
    expect(result.sample).toHaveLength(5);
    expect(result.sample?.[0]).toMatchObject({
      item_id: "item-0",
      title: "Product 0",
      rank: 1,
    });
    expect(result.sample?.[4]).toMatchObject({ item_id: "item-4", rank: 5 });
    expect(success.urls[0]).toContain("q=phone");
    expect(success.urls[0]).toContain(`api_key=${SECRET}`);

    const failure = stubFetch((url) => {
      throw new Error(`connect ECONNREFUSED ${url}`);
    });
    const failed = (await run(
      member,
      "connector.test",
      { id: created.id, query: "phone" },
      { fetchFn: failure.fetchFn },
    )) as ConnectorTestResult;

    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe("fetch_failed");
    expect(failed.error?.message).not.toContain(SECRET);
    expect(failed.error?.message).toContain("[redacted]");

    // Both successful and failed test runs are audited against the connector.
    const testAudits = (await db.select().from(auditLogs)).filter(
      (entry) => entry.action === "connector.test",
    );
    expect(testAudits).toHaveLength(2);
    for (const audit of testAudits) {
      expect(audit.entity).toBe("connector");
      expect(audit.entityId).toBe(created.id);
    }
  });

  it("test without CREDENTIAL_KEY → 503 encryption_not_configured", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);
    const fetchFn = stubFetch(() => jsonResponse({ items: [] })).fetchFn;

    await expect(
      run(
        actor,
        "connector.test",
        { id: created.id, query: "phone" },
        { env: {}, fetchFn },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
  });

  it("invalid jsonpath in responseMap → 400 invalid_params", async () => {
    const actor = makeActor(tenantA);

    await expect(
      createConnector(actor, {
        responseMap: { items: "items", fields: { item_id: "$.id" } },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const created = await createConnector(actor);
    await expect(
      run(actor, "connector.update", {
        id: created.id,
        responseMap: { items: "$.items", fields: { item_id: "$.id[" } },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    expect((await rowById(created.id))?.responseMap).toContain("$.items");
  });

  it("update keeps old authConfig when omitted; delete removes row", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);
    const storedAuth = (await rowById(created.id))?.authConfig;

    const updated = (await run(actor, "connector.update", {
      id: created.id,
      name: "Renamed search",
      endpoint: "https://search2.example.com",
    })) as ConnectorDto;

    expect(updated).toMatchObject({
      id: created.id,
      name: "Renamed search",
      endpoint: "https://search2.example.com",
      authConfig: { type: "header", name: "X-API-Key", value: MASKED },
    });
    // Omitted authConfig is not re-encrypted (same ciphertext, new IV would
    // otherwise change it).
    expect((await rowById(created.id))?.authConfig).toBe(storedAuth);

    const rotated = "rotated-secret-value";
    const rotatedOut = (await run(actor, "connector.update", {
      id: created.id,
      authConfig: { type: "header", name: "X-API-Key", value: rotated },
    })) as ConnectorDto;
    expect(rotatedOut.authConfig.value).toBe(MASKED);
    const rotatedRow = await rowById(created.id);
    expect(rotatedRow?.authConfig).not.toBe(storedAuth);
    expect(rotatedRow?.authConfig).not.toContain(rotated);

    await expect(
      run(actor, "connector.delete", { id: created.id }),
    ).resolves.toEqual({ ok: true });
    expect(await rowById(created.id)).toBeUndefined();
    const deleteAudit = (await db.select().from(auditLogs)).find(
      (entry) => entry.action === "connector.delete",
    );
    expect(deleteAudit?.entity).toBe("connector");
    expect(deleteAudit?.entityId).toBe(created.id);
    await expect(
      run(actor, "connector.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("update decrypts the stored auth before writing (corrupt auth → no partial write)", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);

    await db
      .update(searchConnectors)
      .set({ authConfig: "not-ciphertext" })
      .where(eq(searchConnectors.id, created.id));

    await expect(
      run(actor, "connector.update", { id: created.id, name: "renamed" }),
    ).rejects.toMatchObject({
      // Corrupt ciphertext is the same fail-closed credential error as a
      // missing/rotated key.
      status: 503,
      code: "encryption_not_configured",
    });
    // The row was validated before the UPDATE ran, so the name is untouched.
    expect((await rowById(created.id))?.name).toBe("Primary search");

    // Valid ciphertext whose plaintext fails the auth schema is also rejected
    // before the write (invalid_connector_config, not a partial update).
    const key = await loadCredentialKey({ CREDENTIAL_KEY: HEX_KEY });
    if (key === null) throw new Error("test key should load");
    await db
      .update(searchConnectors)
      .set({
        authConfig: await encryptCredential(
          key,
          JSON.stringify({ type: "header" }),
        ),
      })
      .where(eq(searchConnectors.id, created.id));

    await expect(
      run(actor, "connector.update", { id: created.id, name: "renamed" }),
    ).rejects.toMatchObject({
      status: 500,
      code: "invalid_connector_config",
    });
    expect((await rowById(created.id))?.name).toBe("Primary search");
  });

  it("update repairs corrupt stored auth when a replacement authConfig is supplied", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);

    // Simulate a corrupt row (or ciphertext from a rotated CREDENTIAL_KEY).
    await db
      .update(searchConnectors)
      .set({ authConfig: "not-ciphertext" })
      .where(eq(searchConnectors.id, created.id));

    const replacement: AuthConfig = {
      type: "header",
      name: "X-API-Key",
      value: "repaired-secret-value",
    };
    const updated = (await run(actor, "connector.update", {
      id: created.id,
      name: "Repaired search",
      authConfig: replacement,
    })) as ConnectorDto;

    // A supplied replacement is used for the response, so the corrupt stored
    // value neither blocks the write nor appears in the output.
    expect(updated).toMatchObject({
      id: created.id,
      name: "Repaired search",
      authConfig: { type: "header", name: "X-API-Key", value: MASKED },
    });

    const row = await rowById(created.id);
    if (row === undefined) throw new Error("updated row should exist");
    expect(row.name).toBe("Repaired search");
    expect(row.authConfig).not.toBe("not-ciphertext");
    expect(row.authConfig).not.toContain(replacement.value);

    // The stored replacement decrypts and validates, so the connector is
    // usable again without delete/recreate.
    const key = await loadCredentialKey({ CREDENTIAL_KEY: HEX_KEY });
    if (key === null) throw new Error("test key should load");
    await expect(decryptAuthConfig(key, row.authConfig)).resolves.toEqual(
      replacement,
    );
  });

  it("is tenant scoped and enforces the brief's permissions", async () => {
    const adminA = makeActor(tenantA, "tenant_admin");
    const memberA = makeActor(tenantA, "member");
    const viewerA = makeActor(tenantA, "viewer");
    const adminB = makeActor(tenantB, "tenant_admin");
    const created = await createConnector(adminA);

    // Only tenant admins may create/update/delete.
    await expect(
      createConnector(memberA),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(memberA, "connector.update", { id: created.id, name: "nope" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(memberA, "connector.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // connector.test is allowed for members but not viewers.
    await expect(
      run(viewerA, "connector.test", { id: created.id, query: "q" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // Any foreign tenant id is a 404, indistinguishable from a missing id.
    expect(
      (await run(adminB, "connector.list", {})) as ConnectorDto[],
    ).toHaveLength(0);
    await expect(
      run(adminB, "connector.update", { id: created.id, name: "nope" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(adminB, "connector.delete", { id: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(adminB, "connector.test", { id: created.id, query: "q" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(await rowById(created.id)).toBeDefined();
  });

  it("update with no fields still returns the masked connector; unknown id → 404", async () => {
    const actor = makeActor(tenantA);
    const created = await createConnector(actor);

    const unchanged = (await run(actor, "connector.update", {
      id: created.id,
    })) as ConnectorDto;
    expect(unchanged).toMatchObject({
      id: created.id,
      name: created.name,
      authConfig: { type: "header", name: "X-API-Key", value: MASKED },
    });

    await expect(
      run(actor, "connector.update", { id: "missing", name: "x" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
