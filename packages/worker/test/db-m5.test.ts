/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../src/adapters/cloudflare/db";
import { attributionRuns, playbooks } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("m5 schema", () => {
  it("playbooks defaults isDefault false and roundtrips JSON steps", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const steps = JSON.stringify([
      { type: "snapshots", enabled: true },
      { type: "llm_hypothesis", enabled: true, params: { maxEvidence: 5 } },
    ]);

    await db.insert(playbooks).values({
      id,
      tenantId,
      name: "默认归因 Playbook",
      steps,
    });

    const [row] = await db
      .select()
      .from(playbooks)
      .where(eq(playbooks.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      name: "默认归因 Playbook",
      isDefault: false,
    });
    expect(JSON.parse(row.steps)).toEqual([
      { type: "snapshots", enabled: true },
      { type: "llm_hypothesis", enabled: true, params: { maxEvidence: 5 } },
    ]);

    await db
      .update(playbooks)
      .set({ isDefault: true })
      .where(eq(playbooks.id, id));

    const [updated] = await db
      .select()
      .from(playbooks)
      .where(eq(playbooks.id, id));
    expect(updated.isDefault).toBe(true);
  });

  it("attribution_runs roundtrips status, JSON steps and nullable fields", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const caseId = crypto.randomUUID();
    const playbookId = crypto.randomUUID();
    const startedAt = new Date();

    await db.insert(attributionRuns).values({
      id,
      tenantId,
      caseId,
      playbookId,
      status: "running",
      startedAt,
    });

    const [row] = await db
      .select()
      .from(attributionRuns)
      .where(eq(attributionRuns.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      caseId,
      playbookId,
      status: "running",
      steps: null,
      llmError: null,
      attributionId: null,
      finishedAt: null,
    });
    expect(row.startedAt.getTime()).toBe(
      Math.floor(startedAt.getTime() / 1000) * 1000,
    );

    const steps = JSON.stringify([
      { type: "snapshots", status: "completed", evidence: ["snap-1"] },
      { type: "llm_hypothesis", status: "failed", reason: "invalid output" },
    ]);
    const attributionId = crypto.randomUUID();
    await db
      .update(attributionRuns)
      .set({
        status: "failed",
        steps,
        llmError: "invalid json from model",
        attributionId,
        finishedAt: new Date(),
      })
      .where(eq(attributionRuns.id, id));

    const [updated] = await db
      .select()
      .from(attributionRuns)
      .where(eq(attributionRuns.id, id));
    expect(updated.status).toBe("failed");
    expect(updated.llmError).toBe("invalid json from model");
    expect(updated.attributionId).toBe(attributionId);
    expect(updated.finishedAt).not.toBeNull();
    expect(JSON.parse(updated.steps ?? "null")).toEqual([
      { type: "snapshots", status: "completed", evidence: ["snap-1"] },
      { type: "llm_hypothesis", status: "failed", reason: "invalid output" },
    ]);
  });
});
