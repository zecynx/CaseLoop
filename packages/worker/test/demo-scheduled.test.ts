import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DEMO_RESET_CRON } from "@caseloop/core/demo/gate";
import { cases } from "@caseloop/core/db/schema";
import { createDb } from "../src/adapters/cloudflare/db";
import type { Env } from "../src/env";
import { handleScheduled } from "../src/index";

const KEY = "11".repeat(32);
const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("demo scheduled reset", () => {
  it("seeds only in demo mode", async () => {
    const demoEnv = {
      ...env,
      DEMO_MODE: "true",
      DEMO_BASE_URL: "https://example.com",
      CREDENTIAL_KEY: KEY,
    } as Env;
    const pending: Promise<unknown>[] = [];
    await handleScheduled({ cron: DEMO_RESET_CRON } as ScheduledController, demoEnv, {
      waitUntil: (p: Promise<unknown>) => { pending.push(p); },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    await Promise.all(pending);
    const db = createDb(demoEnv);
    expect(await db.select().from(cases)).toHaveLength(12);

    // Second run exercises the same D1 batch limits and idempotent wipe.
    const again: Promise<unknown>[] = [];
    await handleScheduled({ cron: DEMO_RESET_CRON } as ScheduledController, demoEnv, {
      waitUntil: (p: Promise<unknown>) => { again.push(p); },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    await Promise.all(again);
    expect(await db.select().from(cases)).toHaveLength(12);
  });
});
