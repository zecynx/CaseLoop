/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadQjConfig } from "@caseloop/core/qj/client";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { auditLogs, qjIntegrations } from "@caseloop/core/db/schema";
import type { ActionServices } from "@caseloop/core/runtime/services";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const HEX_KEY = "0123456789abcdef".repeat(4);
const tenantId = "tenant-qj-integration";
const foreignTenantId = "tenant-qj-integration-foreign";

function makeActor(
  role: "tenant_admin" | "member" | "viewer" = "tenant_admin",
  tenant = tenantId,
): Actor {
  return {
    type: "user",
    userId: "user-qj",
    tenantId: tenant,
    role,
    authMethod: "session",
    scopes: ["*"],
  };
}

function run(
  actor: Actor,
  name: string,
  input: unknown,
  services: ActionServices = { credentialKey: HEX_KEY },
): Promise<unknown> {
  return dispatchAction(
    { db, services, passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

function validInput(overrides: Record<string, unknown> = {}) {
  return {
    baseUrl: "https://qj.example.com",
    projectId: "project-1",
    token: "qj-secret-token",
    judgingMode: "llm_panel",
    llmConfigIds: ["llm-a", "llm-b"],
    ...overrides,
  };
}

interface QjIntegrationDto {
  configured: boolean;
  baseUrl?: string;
  projectId?: string;
  judgingMode?: string;
  llmConfigIds?: string[];
  token: string;
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(qjIntegrations);
  await db.delete(auditLogs);
});

describe("qjsIntegration actions", () => {
  it("stores the config encrypted and returns a masked token", async () => {
    await run(
      makeActor(),
      "qjsIntegration.set",
      validInput(),
    );

    const [row] = await db.select().from(qjIntegrations);
    expect(row?.config.startsWith("enc:v1:")).toBe(true);
    expect(row?.config).not.toContain("qj-secret-token");

    const got = (await run(makeActor(), "qjsIntegration.get", {})) as QjIntegrationDto;
    expect(got).toEqual({
      configured: true,
      baseUrl: "https://qj.example.com",
      projectId: "project-1",
      judgingMode: "llm_panel",
      llmConfigIds: ["llm-a", "llm-b"],
      token: "••••",
    });
  });

  it("overwrites the tenant row on a second set", async () => {
    await run(makeActor(), "qjsIntegration.set", validInput());
    await run(
      makeActor(),
      "qjsIntegration.set",
      validInput({ projectId: "project-2", token: "new-secret" }),
    );

    const rows = await db.select().from(qjIntegrations);
    expect(rows).toHaveLength(1);
    const got = (await run(makeActor(), "qjsIntegration.get", {})) as QjIntegrationDto;
    expect(got.projectId).toBe("project-2");
    expect(rows[0]?.config).not.toContain("new-secret");
  });

  it("deletes idempotently and reports unconfigured", async () => {
    await run(makeActor(), "qjsIntegration.set", validInput());

    await expect(
      run(makeActor(), "qjsIntegration.delete", {}),
    ).resolves.toEqual({ ok: true });
    await expect(
      run(makeActor(), "qjsIntegration.delete", {}),
    ).resolves.toEqual({ ok: true });

    await expect(
      run(makeActor(), "qjsIntegration.get", {}),
    ).resolves.toEqual({ configured: false, token: "" });
    expect(await db.select().from(qjIntegrations)).toHaveLength(0);
  });

  it("fails closed without a credential key", async () => {
    await expect(
      run(makeActor(), "qjsIntegration.set", validInput(), {}),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
  });

  it.each([
    { name: "human_llm with two ids", judgingMode: "human_llm", ids: ["a", "b"] },
    { name: "llm_panel with one id", judgingMode: "llm_panel", ids: ["a"] },
    { name: "llm_cascade with duplicate ids", judgingMode: "llm_cascade", ids: ["a", "a"] },
  ])("rejects $name", async ({ judgingMode, ids }) => {
    await expect(
      run(
        makeActor(),
        "qjsIntegration.set",
        validInput({ judgingMode, llmConfigIds: ids }),
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("scopes every action to tenant admins", async () => {
    const viewer = makeActor("viewer");
    await expect(
      run(viewer, "qjsIntegration.set", validInput()),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(viewer, "qjsIntegration.get", {}),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(viewer, "qjsIntegration.delete", {}),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    const foreign = makeActor("tenant_admin", foreignTenantId);
    await run(makeActor(), "qjsIntegration.set", validInput());
    await expect(
      run(foreign, "qjsIntegration.get", {}),
    ).resolves.toEqual({ configured: false, token: "" });
  });

  it("writes an audit entry for set", async () => {
    await run(makeActor(), "qjsIntegration.set", validInput());

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "qjsIntegration.set"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity: "qj_integration",
      tenantId,
    });
    expect(audit[0]?.detail).not.toContain("qj-secret-token");
  });

  it("returns 503 for a stored config that cannot be decrypted", async () => {
    await run(makeActor(), "qjsIntegration.set", validInput());
    await db
      .update(qjIntegrations)
      .set({ config: "enc:v1:not-valid" })
      .where(eq(qjIntegrations.tenantId, tenantId));

    await expect(
      run(makeActor(), "qjsIntegration.get", {}),
    ).rejects.toMatchObject({
      status: 503,
      code: "encryption_not_configured",
    });
  });
});

describe("loadQjConfig", () => {
  it("returns the decrypted config and null on any failure", async () => {
    await run(makeActor(), "qjsIntegration.set", validInput());

    await expect(
      loadQjConfig(db, { credentialKey: HEX_KEY }, tenantId),
    ).resolves.toEqual(validInput());

    await expect(
      loadQjConfig(db, {}, tenantId),
    ).resolves.toBeNull();
    await expect(
      loadQjConfig(db, { credentialKey: HEX_KEY }, foreignTenantId),
    ).resolves.toBeNull();
  });
});
