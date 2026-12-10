import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { selectPasswordHasher } from "@caseloop/core/auth/password-hasher";
import { attributionRuns } from "@caseloop/core/db/schema";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "@caseloop/core/demo/constants";
import { seedDemoData } from "@caseloop/core/demo/seed";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import type { Env } from "../src/env";
import { app } from "../src/index";
import { handleQueue } from "../src/queue";

const KEY = "11".repeat(32);
const testEnv = env as unknown as Env;
const DEMO_ENV = {
  ...env,
  DEMO_MODE: "true",
  DEMO_RESET_TOKEN: "test-token",
  DEMO_BASE_URL: "https://example.com",
  CREDENTIAL_KEY: KEY,
} as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
  await seedDemoData(createDb(DEMO_ENV), {
    passwords: selectPasswordHasher(true, passwordHasher),
    credentialKey: KEY,
    baseUrl: "https://example.com",
  });
});

describe("demo worker routes", () => {
  it("logs in with PBKDF2 and guards config actions", async () => {
    const login = await app.request(
      "https://example.com/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: DEMO_ADMIN_EMAIL, password: DEMO_PASSWORD }),
      },
      DEMO_ENV,
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

    const blocked = await app.request(
      "https://example.com/api/actions/member.invite",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ email: "x@example.com", role: "viewer" }),
      },
      DEMO_ENV,
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "demo_guarded" });

    const allowed = await app.request(
      "https://example.com/api/actions/case.create",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ query: "演示新 case" }),
      },
      DEMO_ENV,
    );
    expect(allowed.status).toBe(200);
  });

  it("reports demo status for both environments", async () => {
    const demo = await app.request("https://example.com/api/demo/status", {}, DEMO_ENV);
    expect(await demo.json()).toEqual({ demo: true, resetCron: "47 3 * * *" });
    const plain = await app.request("https://example.com/api/demo/status", {}, env as Env);
    expect(await plain.json()).toEqual({ demo: false });
  });

  it("runs attribution through the demo fetch in the queue consumer", async () => {
    const db = createDb(DEMO_ENV);
    const before = await db
      .select()
      .from(attributionRuns)
      .where(eq(attributionRuns.caseId, "demo-case-03"));
    const acked: string[] = [];
    const batch = {
      queue: "case-attribution",
      messages: [
        {
          id: "demo-message-1",
          body: { caseId: "demo-case-03", tenantId: "demo-tenant" },
          ack: () => acked.push("demo-message-1"),
          retry: () => {
            throw new Error("message was retried");
          },
        },
      ],
    } as unknown as MessageBatch;
    await handleQueue(batch, DEMO_ENV, {} as ExecutionContext);
    expect(acked).toEqual(["demo-message-1"]);
    const after = await db
      .select()
      .from(attributionRuns)
      .where(eq(attributionRuns.caseId, "demo-case-03"));
    expect(after).toHaveLength(before.length + 1);
    expect(after.some((run) => run.status === "completed")).toBe(true);
  });
});
