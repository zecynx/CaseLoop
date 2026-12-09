/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import {
  attributions,
  auditLogs,
  caseEvents,
  cases,
  trustPolicies,
} from "@caseloop/core/db/schema";
import type { AttributionDto, CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env } from "../src/env";
import type { TrustRow } from "@caseloop/core/actions/trust";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const base = { db, services: {}, passwords: passwordHasher };

const tenantId = "tenant-trust-a";

function makeActor(
  type: "user" | "token",
  role: Actor["role"] = "member",
): Actor {
  return {
    type,
    userId: "user-trust-1",
    tenantId,
    role,
    authMethod: type === "token" ? "token" : "session",
    scopes: ["*"],
  };
}

const sessionActor = makeActor("user");
const tokenActor = makeActor("token");
const adminActor = makeActor("user", "tenant_admin");

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(trustPolicies);
  await db.delete(caseEvents);
  await db.delete(attributions);
  await db.delete(cases);
});

async function createProposedAttribution(): Promise<{
  caseId: string;
  attributionId: string;
}> {
  const created = (await dispatchAction(base, sessionActor, "case.create", {
    query: "trust policy check",
  })) as CaseDto;
  await dispatchAction(base, sessionActor, "case.transition", {
    id: created.id,
    to: "triaged",
  });
  const attribution = (await dispatchAction(
    base,
    sessionActor,
    "case.submitAttribution",
    {
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
    },
  )) as AttributionDto;
  return { caseId: created.id, attributionId: attribution.id };
}

describe("trust policy", () => {
  it("token actor calling confirm-default action → 403 trust_requires_human", async () => {
    const { caseId, attributionId } = await createProposedAttribution();

    await expect(
      dispatchAction(base, tokenActor, "case.confirmAttribution", {
        caseId,
        attributionId,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "trust_requires_human",
    });

    // Nothing was confirmed: the handler never ran.
    const [attribution] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, attributionId));
    expect(attribution.status).toBe("proposed");
  });

  it("after trust.set flips to auto, the same token succeeds", async () => {
    const { caseId, attributionId } = await createProposedAttribution();

    const set = await dispatchAction(base, adminActor, "trust.set", {
      action: "case.confirmAttribution",
      trust: "auto",
    });
    expect(set).toEqual({ action: "case.confirmAttribution", trust: "auto" });

    const confirmed = (await dispatchAction(
      base,
      tokenActor,
      "case.confirmAttribution",
      { caseId, attributionId },
    )) as CaseDto;
    expect(confirmed).toMatchObject({
      id: caseId,
      status: "attributed",
      currentAttributionId: attributionId,
    });

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "trust.set"));
    expect(audit.entity).toBe("trust_policy");
  });

  it("session user is unaffected by trust policy", async () => {
    const { caseId, attributionId } = await createProposedAttribution();

    // The default is still "confirm", yet a human session may proceed.
    const confirmed = (await dispatchAction(
      base,
      sessionActor,
      "case.confirmAttribution",
      { caseId, attributionId },
    )) as CaseDto;
    expect(confirmed.status).toBe("attributed");
  });

  it("trust.set with unknown action → 400 invalid_params; list shows override flag", async () => {
    await expect(
      dispatchAction(base, adminActor, "trust.set", {
        action: "nope.missing",
        trust: "auto",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    await dispatchAction(base, adminActor, "trust.set", {
      action: "case.confirmAttribution",
      trust: "auto",
    });

    const { rows } = (await dispatchAction(base, tokenActor, "trust.list", {})) as {
      rows: TrustRow[];
    };

    expect(rows.find((row) => row.action === "case.confirmAttribution")).toEqual(
      {
        action: "case.confirmAttribution",
        trustDefault: "confirm",
        trust: "auto",
        overridden: true,
      },
    );
    expect(rows.find((row) => row.action === "case.create")).toEqual({
      action: "case.create",
      trustDefault: "auto",
      trust: "auto",
      overridden: false,
    });
  });
});
