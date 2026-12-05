import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDb } from "../db/client";
import {
  attributions,
  caseEvents,
  cases,
  type AttributionCategory,
  type CaseStatus,
} from "../db/schema";
import {
  assertTransition,
  InvalidTransition,
  serializeAttribution,
  serializeCase,
  type AttributionDto,
  type CaseDto,
} from "../domain/case-machine";
import { eventActor, findCase } from "./case";
import { ActionError, defineAction, type Permission } from "./types";

const ATTRIBUTION_CATEGORIES = [
  "分词",
  "同义词",
  "召回",
  "排序",
  "数据",
  "前端",
  "其他",
] as const satisfies readonly AttributionCategory[];

// Submit only makes sense before the case has moved into fixing.
const SUBMITTABLE_STATUSES: readonly CaseStatus[] = [
  "new",
  "triaged",
  "reopened",
];

const attributionWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const submitInput = z.object({
  caseId: z.string().min(1),
  category: z.enum(ATTRIBUTION_CATEGORIES),
  hypothesis: z.string().trim().min(1).max(2000),
  confidence: z.number().int().min(0).max(100).optional(),
  evidence: z.array(z.unknown()).optional(),
});

const confirmInput = z.object({
  caseId: z.string().min(1),
  attributionId: z.string().min(1),
});

const rejectInput = z.object({
  caseId: z.string().min(1),
  attributionId: z.string().min(1),
  reason: z.string().max(2000).optional(),
});

/** Attribution lookups are always scoped through the owning case. */
async function findAttribution(
  db: DrizzleDb,
  caseId: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(attributions)
    .where(and(eq(attributions.id, id), eq(attributions.caseId, caseId)))
    .limit(1);
  return row;
}

function invalidTransition(error: unknown): never {
  if (error instanceof InvalidTransition) {
    throw new ActionError(409, "invalid_transition");
  }
  throw error;
}

export const submitAttributionAction = defineAction<
  z.infer<typeof submitInput>,
  AttributionDto
>({
  name: "case.submitAttribution",
  description: "Propose an attribution hypothesis for a case.",
  input: submitInput,
  permission: attributionWritePermission,
  trustDefault: "auto",
  audit: {
    entity: "attribution",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (!SUBMITTABLE_STATUSES.includes(row.status)) {
      throw new ActionError(409, "invalid_state");
    }

    const now = new Date();
    const id = crypto.randomUUID();
    const attribution = {
      id,
      caseId: row.id,
      category: input.category,
      hypothesis: input.hypothesis,
      confidence: input.confidence ?? null,
      evidence:
        input.evidence === undefined ? null : JSON.stringify(input.evidence),
      status: "proposed" as const,
      // M2 all actors are human; agent-proposed attributions arrive in M5.
      proposedBy: "human" as const,
      createdAt: now,
    };

    await ctx.db.batch([
      ctx.db.insert(attributions).values(attribution),
      ctx.db
        .update(cases)
        .set({ updatedAt: now })
        .where(eq(cases.id, row.id)),
      ctx.db.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution",
        payload: JSON.stringify({
          attributionId: id,
          category: attribution.category,
          hypothesis: attribution.hypothesis,
        }),
        createdAt: now,
      }),
    ]);

    return serializeAttribution(attribution);
  },
});

export const confirmAttributionAction = defineAction<
  z.infer<typeof confirmInput>,
  CaseDto
>({
  name: "case.confirmAttribution",
  description: "Confirm a proposed attribution and move the case to attributed.",
  input: confirmInput,
  permission: attributionWritePermission,
  trustDefault: "confirm",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    const attribution = await findAttribution(
      ctx.db,
      row.id,
      input.attributionId,
    );
    if (attribution === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (attribution.status !== "proposed") {
      throw new ActionError(409, "invalid_state");
    }

    try {
      assertTransition(row.status, "attributed");
    } catch (error) {
      invalidTransition(error);
    }

    const now = new Date();
    const confirmed = { ...attribution, status: "confirmed" as const };
    const updatedCase = {
      ...row,
      status: "attributed" as const,
      currentAttributionId: attribution.id,
      updatedAt: now,
    };

    await ctx.db.batch([
      ctx.db
        .update(attributions)
        .set({ status: "confirmed" })
        .where(eq(attributions.id, attribution.id)),
      ctx.db
        .update(cases)
        .set({
          status: "attributed",
          currentAttributionId: attribution.id,
          updatedAt: now,
        })
        .where(eq(cases.id, row.id)),
      ctx.db.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution",
        fromStatus: row.status,
        toStatus: "attributed",
        payload: JSON.stringify({
          attributionId: attribution.id,
          action: "confirmed",
          category: attribution.category,
        }),
        createdAt: now,
      }),
    ]);

    return serializeCase(updatedCase, undefined, confirmed);
  },
});

export const rejectAttributionAction = defineAction<
  z.infer<typeof rejectInput>,
  CaseDto
>({
  name: "case.rejectAttribution",
  description: "Reject an attribution and return the case to triaged.",
  input: rejectInput,
  permission: attributionWritePermission,
  trustDefault: "confirm",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    const attribution = await findAttribution(
      ctx.db,
      row.id,
      input.attributionId,
    );
    if (attribution === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (attribution.status === "rejected") {
      throw new ActionError(409, "invalid_state");
    }

    // Only the pinned (confirmed) attribution drives the case back to triaged.
    // Rejecting a competing proposal leaves the case status untouched, and an
    // already-triaged case is a valid no-op transition.
    const isPinned = row.currentAttributionId === attribution.id;
    if (isPinned && row.status !== "triaged") {
      try {
        assertTransition(row.status, "triaged");
      } catch (error) {
        invalidTransition(error);
      }
    }

    const now = new Date();
    // A rejected attribution is no longer the case's current answer.
    const currentAttributionId = isPinned ? null : row.currentAttributionId;
    const status: CaseStatus = isPinned ? "triaged" : row.status;
    const updatedCase = {
      ...row,
      status,
      currentAttributionId,
      updatedAt: now,
    };

    await ctx.db.batch([
      ctx.db
        .update(attributions)
        .set({ status: "rejected" })
        .where(eq(attributions.id, attribution.id)),
      ctx.db
        .update(cases)
        .set({ status, currentAttributionId, updatedAt: now })
        .where(eq(cases.id, row.id)),
      ctx.db.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution",
        fromStatus: row.status,
        toStatus: status,
        payload: JSON.stringify({
          attributionId: attribution.id,
          action: "rejected",
          category: attribution.category,
          reason: input.reason ?? null,
        }),
        createdAt: now,
      }),
    ]);

    return serializeCase(updatedCase);
  },
});
