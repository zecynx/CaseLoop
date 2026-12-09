/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import { auditLogs, playbooks } from "@caseloop/core/db/schema";
import {
  DEFAULT_PLAYBOOK_STEPS,
  PLAYBOOK_STEP_TYPES,
  parsePlaybookSteps,
  playbookStepsSchema,
  type PlaybookStep,
} from "@caseloop/core/domain/playbook";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const tenantA = "tenant-playbook-a";
const tenantB = "tenant-playbook-b";

interface PlaybookDto {
  id: string;
  name: string;
  steps: PlaybookStep[];
  isDefault: boolean;
  updatedAt: Date;
}

function makeActor(
  tenantId: string,
  role: "tenant_admin" | "member" | "viewer" = "tenant_admin",
  userId = "user-1",
): Actor {
  return {
    type: "user",
    userId,
    tenantId,
    role,
    authMethod: "session",
    scopes: ["*"],
  };
}

function run(actor: Actor, name: string, input: unknown): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices({}), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

function validSteps(): PlaybookStep[] {
  return DEFAULT_PLAYBOOK_STEPS.map((step) => ({ ...step }));
}

async function playbookRows() {
  return db.select().from(playbooks).orderBy(playbooks.createdAt);
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(playbooks);
});

describe("playbook steps domain schema", () => {
  it("declares the v1 step types with llm_hypothesis last by default", () => {
    expect(PLAYBOOK_STEP_TYPES).toEqual([
      "latest_snapshot",
      "snapshot_diff",
      "query_features",
      "case_history",
      "llm_hypothesis",
    ]);
    expect(DEFAULT_PLAYBOOK_STEPS.map((step) => step.type)).toEqual(
      PLAYBOOK_STEP_TYPES,
    );
    expect(DEFAULT_PLAYBOOK_STEPS.every((step) => step.enabled)).toBe(true);
  });

  it("rejects a missing llm_hypothesis step", () => {
    const steps = validSteps().filter(
      (step) => step.type !== "llm_hypothesis",
    );
    expect(playbookStepsSchema.safeParse(steps).success).toBe(false);
  });

  it("rejects a disabled llm_hypothesis step", () => {
    const steps = validSteps();
    steps[steps.length - 1] = { type: "llm_hypothesis", enabled: false };
    expect(playbookStepsSchema.safeParse(steps).success).toBe(false);
  });

  it("rejects llm_hypothesis when it is not the last step", () => {
    const steps = validSteps();
    const reordered = [
      steps[steps.length - 1],
      ...steps.slice(0, steps.length - 1),
    ];
    expect(playbookStepsSchema.safeParse(reordered).success).toBe(false);
  });

  it("accepts the default steps and evidence steps toggled off", () => {
    expect(playbookStepsSchema.safeParse(validSteps()).success).toBe(true);

    const toggled = validSteps().map((step) =>
      step.type === "snapshot_diff" ? { ...step, enabled: false } : step,
    );
    expect(playbookStepsSchema.safeParse(toggled).success).toBe(true);
  });

  it("rejects unknown step types and non-boolean enabled", () => {
    const unknownType = validSteps();
    unknownType[0] = { type: "not_a_step" as never, enabled: true };
    expect(playbookStepsSchema.safeParse(unknownType).success).toBe(false);

    const nonBoolean = validSteps();
    nonBoolean[0] = { type: "latest_snapshot", enabled: "yes" as never };
    expect(playbookStepsSchema.safeParse(nonBoolean).success).toBe(false);
  });

  it("parsePlaybookSteps falls back to defaults on corrupt JSON", () => {
    expect(parsePlaybookSteps("{not json")).toEqual(DEFAULT_PLAYBOOK_STEPS);
    expect(parsePlaybookSteps("null")).toEqual(DEFAULT_PLAYBOOK_STEPS);
    expect(parsePlaybookSteps("")).toEqual(DEFAULT_PLAYBOOK_STEPS);
  });

  it("parsePlaybookSteps falls back when stored steps violate the schema", () => {
    const missingHypothesis = JSON.stringify(
      validSteps().filter((step) => step.type !== "llm_hypothesis"),
    );
    expect(parsePlaybookSteps(missingHypothesis)).toEqual(
      DEFAULT_PLAYBOOK_STEPS,
    );
  });

  it("parsePlaybookSteps returns stored steps when valid", () => {
    const stored = validSteps().map((step) =>
      step.type === "query_features" ? { ...step, enabled: false } : step,
    );
    expect(parsePlaybookSteps(JSON.stringify(stored))).toEqual(stored);
  });
});

describe("playbook actions", () => {
  it("playbook.get lazily seeds the default playbook on first read", async () => {
    const viewer = makeActor(tenantA, "viewer");

    const first = (await run(viewer, "playbook.get", {})) as PlaybookDto;
    expect(first).toMatchObject({
      name: "默认 playbook",
      steps: DEFAULT_PLAYBOOK_STEPS,
      isDefault: true,
    });
    expect(first.id).toEqual(expect.any(String));

    const rows = await playbookRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.id,
      tenantId: tenantA,
      name: "默认 playbook",
      isDefault: true,
    });
    expect(JSON.parse(rows[0].steps)).toEqual(DEFAULT_PLAYBOOK_STEPS);
    expect(rows[0].updatedAt).toEqual(first.updatedAt);

    // The second read reuses the seeded row instead of seeding again.
    const second = (await run(viewer, "playbook.get", {})) as PlaybookDto;
    expect(second.id).toBe(first.id);
    expect(await playbookRows()).toHaveLength(1);
  });

  it("playbook.update replaces steps and returns the updated DTO", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const seeded = (await run(admin, "playbook.get", {})) as PlaybookDto;

    const next = validSteps().map((step) =>
      step.type === "snapshot_diff" ? { ...step, enabled: false } : step,
    );
    const updated = (await run(admin, "playbook.update", {
      steps: next,
    })) as PlaybookDto;

    expect(updated).toMatchObject({
      id: seeded.id,
      name: "默认 playbook",
      isDefault: true,
      steps: next,
    });
    expect(updated.updatedAt).toBeInstanceOf(Date);

    const rows = await playbookRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].steps)).toEqual(next);

    const reread = (await run(admin, "playbook.get", {})) as PlaybookDto;
    expect(reread.id).toBe(seeded.id);
    expect(reread.steps).toEqual(next);
  });

  it("playbook.update seeds the default playbook before the first update", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const next = validSteps();

    const updated = (await run(admin, "playbook.update", {
      steps: next,
    })) as PlaybookDto;

    const rows = await playbookRows();
    expect(rows).toHaveLength(1);
    expect(updated).toMatchObject({
      id: rows[0].id,
      name: "默认 playbook",
      isDefault: true,
      steps: next,
    });
  });

  it("playbook.update is admin-only; get is open to every role", async () => {
    const member = makeActor(tenantA, "member");
    const viewer = makeActor(tenantA, "viewer");

    await expect(
      run(member, "playbook.update", { steps: validSteps() }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(viewer, "playbook.update", { steps: validSteps() }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    for (const actor of [makeActor(tenantA, "tenant_admin"), member, viewer]) {
      expect(await run(actor, "playbook.get", {})).toMatchObject({
        name: "默认 playbook",
      });
    }
  });

  it("playbook.update rejects invalid steps with 400 and leaves the row unchanged", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const seeded = (await run(admin, "playbook.get", {})) as PlaybookDto;

    const withoutHypothesis = validSteps().filter(
      (step) => step.type !== "llm_hypothesis",
    );
    await expect(
      run(admin, "playbook.update", { steps: withoutHypothesis }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const disabledHypothesis = validSteps();
    disabledHypothesis[disabledHypothesis.length - 1] = {
      type: "llm_hypothesis",
      enabled: false,
    };
    await expect(
      run(admin, "playbook.update", { steps: disabledHypothesis }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const [row] = await playbookRows();
    expect(row.id).toBe(seeded.id);
    expect(JSON.parse(row.steps)).toEqual(DEFAULT_PLAYBOOK_STEPS);
  });

  it("playbook.update ignores fields other than steps", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const seeded = (await run(admin, "playbook.get", {})) as PlaybookDto;

    const updated = (await run(admin, "playbook.update", {
      steps: validSteps(),
      name: "renamed",
      isDefault: false,
    })) as PlaybookDto;

    expect(updated.name).toBe(seeded.name);
    expect(updated.isDefault).toBe(true);
    const [row] = await playbookRows();
    expect(row.name).toBe("默认 playbook");
    expect(row.isDefault).toBe(true);
  });

  it("is tenant scoped: each tenant gets its own default playbook", async () => {
    const adminA = makeActor(tenantA, "tenant_admin");
    const adminB = makeActor(tenantB, "tenant_admin");

    const a = (await run(adminA, "playbook.get", {})) as PlaybookDto;
    const b = (await run(adminB, "playbook.get", {})) as PlaybookDto;
    expect(a.id).not.toBe(b.id);
    expect(await playbookRows()).toHaveLength(2);

    const nextA = validSteps().map((step) =>
      step.type === "case_history" ? { ...step, enabled: false } : step,
    );
    await run(adminA, "playbook.update", { steps: nextA });

    const bAfter = (await run(adminB, "playbook.get", {})) as PlaybookDto;
    expect(bAfter.id).toBe(b.id);
    expect(bAfter.steps).toEqual(DEFAULT_PLAYBOOK_STEPS);
  });

  it("audits get and update against the tenant playbook row", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const seeded = (await run(admin, "playbook.get", {})) as PlaybookDto;
    await run(admin, "playbook.update", { steps: validSteps() });

    const audits = await db.select().from(auditLogs);
    const getAudit = audits.find(
      (entry) => entry.action === "playbook.get",
    );
    expect(getAudit).toBeDefined();
    expect(getAudit?.tenantId).toBe(tenantA);
    expect(getAudit?.entity).toBe("playbook");
    expect(getAudit?.entityId).toBe(seeded.id);

    const updateAudit = audits.find(
      (entry) => entry.action === "playbook.update",
    );
    expect(updateAudit).toBeDefined();
    expect(updateAudit?.tenantId).toBe(tenantA);
    expect(updateAudit?.entity).toBe("playbook");
    expect(updateAudit?.entityId).toBe(seeded.id);
  });

  it("stores a corrupt row defensively and still serves defaults", async () => {
    const now = new Date();
    await db.insert(playbooks).values({
      id: "corrupt-playbook",
      tenantId: tenantA,
      name: "broken",
      steps: "{not json",
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    });

    const result = (await run(
      makeActor(tenantA, "viewer"),
      "playbook.get",
      {},
    )) as PlaybookDto;
    expect(result.id).toBe("corrupt-playbook");
    expect(result.steps).toEqual(DEFAULT_PLAYBOOK_STEPS);

    // The corrupt row stays selected (no duplicate seed) and is repaired by an
    // update.
    expect(
      await db
        .select()
        .from(playbooks)
        .where(eq(playbooks.tenantId, tenantA)),
    ).toHaveLength(1);
    await run(makeActor(tenantA, "tenant_admin"), "playbook.update", {
      steps: validSteps(),
    });
    const [row] = await db
      .select()
      .from(playbooks)
      .where(eq(playbooks.id, "corrupt-playbook"));
    expect(JSON.parse(row.steps)).toEqual(DEFAULT_PLAYBOOK_STEPS);
  });
});
