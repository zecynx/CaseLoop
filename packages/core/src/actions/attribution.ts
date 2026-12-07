import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Database, DrizzleDb } from "../db/database";
import {
  attributions,
  caseEvents,
  cases,
  type AttributionCategory,
} from "../db/schema";
import {
  assertTransition,
  InvalidTransition,
  serializeAttribution,
  serializeCase,
  type AttributionDto,
  type CaseDto,
} from "../domain/case-machine";
import { enqueueAttribution, eventActor, findCase } from "./case";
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

const attributionWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const attributionReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const caseIdInput = z.object({
  caseId: z.string().min(1),
});

const submitInput = caseIdInput.extend({
  category: z.enum(ATTRIBUTION_CATEGORIES),
  hypothesis: z.string().trim().min(1).max(2000),
  confidence: z.number().int().min(0).max(100).optional(),
  // Arbitrary, self-contained evidence (parsed JSON) — stored as JSON text.
  evidence: z.unknown().optional(),
});

const rejectInput = caseIdInput.extend({
  reason: z.string().trim().min(1).max(2000),
});

/** Attribution lookups are always scoped through the owning case. */
async function findAttribution(db: Database, caseId: string, id: string) {
  const [row] = await db
    .select()
    .from(attributions)
    .where(and(eq(attributions.id, id), eq(attributions.caseId, caseId)))
    .limit(1);
  return row;
}

/** Latest proposal awaiting a human decision. */
async function findLatestProposed(db: Database, caseId: string) {
  const [row] = await db
    .select()
    .from(attributions)
    .where(
      and(eq(attributions.caseId, caseId), eq(attributions.status, "proposed")),
    )
    .orderBy(desc(attributions.createdAt), desc(attributions.id))
    .limit(1);
  return row;
}

function invalidTransition(error: unknown): never {
  if (error instanceof InvalidTransition) {
    throw new ActionError(409, "invalid_transition");
  }
  throw error;
}

/**
 * Propose an attribution. Status never changes here: a proposal on any state
 * (including closed) is harmless history. Confirm is the only path that pins.
 */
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
    entity: "case",
    entityId: (out) => out.caseId,
  },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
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
      // Human proposal path; the attribution agent writes proposedBy "agent".
      proposedBy: "human" as const,
      createdAt: now,
    };

    await ctx.db.unitOfWork((tx) => [
      tx.insert(attributions).values(attribution),
      tx
        .update(cases)
        .set({ updatedAt: now })
        .where(eq(cases.id, row.id)),
      tx.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution",
        payload: JSON.stringify({
          attributionId: id,
          category: attribution.category,
          proposedBy: attribution.proposedBy,
        }),
        createdAt: now,
      }),
    ]);

    return serializeAttribution(attribution);
  },
});

export const confirmAttributionAction = defineAction<
  z.infer<typeof caseIdInput>,
  CaseDto
>({
  name: "case.confirmAttribution",
  description: "Confirm the latest proposed attribution and move to attributed.",
  input: caseIdInput,
  permission: attributionWritePermission,
  trustDefault: "confirm",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    try {
      assertTransition(row.status, "attributed");
    } catch (error) {
      invalidTransition(error);
    }

    const attribution = await findLatestProposed(ctx.db, row.id);
    if (attribution === undefined) {
      throw new ActionError(409, "no_pending_attribution");
    }

    const now = new Date();
    const confirmed = { ...attribution, status: "confirmed" as const };

    await ctx.db.unitOfWork((tx) => [
      tx
        .update(attributions)
        .set({ status: "confirmed" })
        .where(eq(attributions.id, attribution.id)),
      tx
        .update(cases)
        .set({
          status: "attributed",
          currentAttributionId: attribution.id,
          updatedAt: now,
        })
        .where(eq(cases.id, row.id)),
      tx.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "transition",
        fromStatus: row.status,
        toStatus: "attributed",
        createdAt: now,
      }),
      tx.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution",
        payload: JSON.stringify({
          attributionId: attribution.id,
          category: attribution.category,
          confirmedBy: ctx.actor.userId ?? ctx.actor.type,
        }),
        createdAt: now,
      }),
    ]);

    return serializeCase(
      {
        ...row,
        status: "attributed",
        currentAttributionId: attribution.id,
        updatedAt: now,
      },
      undefined,
      confirmed,
    );
  },
});

/**
 * Reject a proposal. On triaged, reject the latest pending proposal and keep
 * the status; on attributed, reject the pinned attribution and return to
 * triaged. Rejection never enqueues: a rerun is an explicit human choice.
 */
export const rejectAttributionAction = defineAction<
  z.infer<typeof rejectInput>,
  CaseDto
>({
  name: "case.rejectAttribution",
  description: "Reject a proposed attribution, returning attributed to triaged.",
  input: rejectInput,
  permission: attributionWritePermission,
  trustDefault: "confirm",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    let attribution: typeof attributions.$inferSelect | undefined;
    let status = row.status;
    let currentAttributionId = row.currentAttributionId;

    if (row.status === "triaged") {
      attribution = await findLatestProposed(ctx.db, row.id);
    } else if (row.status === "attributed") {
      if (row.currentAttributionId !== null) {
        attribution = await findAttribution(
          ctx.db,
          row.id,
          row.currentAttributionId,
        );
      }
      status = "triaged";
      currentAttributionId = null;
    } else {
      throw new ActionError(409, "invalid_transition");
    }

    if (attribution === undefined) {
      throw new ActionError(
        409,
        row.status === "triaged"
          ? "no_pending_attribution"
          : "invalid_transition",
      );
    }

    const now = new Date();
    const attributionEvent = (tx: DrizzleDb) =>
      tx.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: row.id,
        ...eventActor(ctx.actor),
        kind: "attribution" as const,
        payload: JSON.stringify({
          attributionId: attribution.id,
          reason: input.reason,
        }),
        createdAt: now,
      });

    if (row.status === "attributed") {
      // A status move gets its own transition event alongside the rejection.
      await ctx.db.unitOfWork((tx) => [
        tx
          .update(attributions)
          .set({ status: "rejected" })
          .where(eq(attributions.id, attribution.id)),
        tx
          .update(cases)
          .set({ status, currentAttributionId, updatedAt: now })
          .where(eq(cases.id, row.id)),
        tx.insert(caseEvents).values({
          id: crypto.randomUUID(),
          caseId: row.id,
          ...eventActor(ctx.actor),
          kind: "transition",
          fromStatus: row.status,
          toStatus: status,
          createdAt: now,
        }),
        attributionEvent(tx),
      ]);
    } else {
      await ctx.db.unitOfWork((tx) => [
        tx
          .update(attributions)
          .set({ status: "rejected" })
          .where(eq(attributions.id, attribution.id)),
        tx
          .update(cases)
          .set({ status, currentAttributionId, updatedAt: now })
          .where(eq(cases.id, row.id)),
        attributionEvent(tx),
      ]);
    }

    return serializeCase({
      ...row,
      status,
      currentAttributionId,
      updatedAt: now,
    });
  },
});

export const runAttributionAction = defineAction<
  z.infer<typeof caseIdInput>,
  { enqueued: boolean }
>({
  name: "attribution.run",
  description: "Run the attribution playbook now for a triaged case.",
  input: caseIdInput,
  permission: attributionWritePermission,
  trustDefault: "auto",
  audit: { entity: "case", entityId: (_out, input) => input.caseId },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    // A proposal is only actionable from triaged; running elsewhere is waste.
    if (row.status !== "triaged") {
      throw new ActionError(400, "invalid_params");
    }

    const enqueued = await enqueueAttribution(
      ctx.services,
      row.id,
      ctx.actor.tenantId,
    );
    return { enqueued };
  },
});

export const listAttributionsAction = defineAction<
  z.infer<typeof caseIdInput>,
  AttributionDto[]
>({
  name: "attribution.list",
  description: "List a case's attribution history, newest first.",
  input: caseIdInput,
  permission: attributionReadPermission,
  trustDefault: "auto",
  audit: { entity: "case", entityId: (_out, input) => input.caseId },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    const rows = await ctx.db
      .select()
      .from(attributions)
      .where(eq(attributions.caseId, row.id))
      .orderBy(desc(attributions.createdAt), desc(attributions.id));

    return rows.map(serializeAttribution);
  },
});
