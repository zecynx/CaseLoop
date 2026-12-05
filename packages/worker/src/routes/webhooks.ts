import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { dispatchAction } from "../actions";
import { ActionError } from "../actions/types";
import { createDb } from "../db/client";
import type { CaseSeverity } from "../db/schema";
import { requireAuth, type AppEnv } from "../middleware/auth";

// Mirrors case.create's query/description/severity inputs, minus title and
// source: a webhook report is always source="webhook".
const CASE_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const satisfies readonly CaseSeverity[];

const reportInput = z.object({
  query: z.string().trim().min(1).max(500),
  description: z.string().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
});

/** ActionError across duplicated bundles: fall back to the constructor name. */
function isActionError(error: unknown): error is ActionError {
  if (error instanceof ActionError) return true;
  return error instanceof Error && error.constructor.name === "ActionError";
}

export const webhookRoutes = new Hono<AppEnv>();

/**
 * Inbound report webhook. This is a thin wrapper over the command layer: the
 * actor (and therefore the tenant) comes from the credential, never the body,
 * and scope/trust enforcement happens inside dispatchAction.
 */
webhookRoutes.post("/report", requireAuth, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) {
    return c.json({ error: "unauthorized" }, 401);
  }

  try {
    // A malformed body is a client error, not an internal one: map the
    // SyntaxError to the bridge's 400 invalid_params envelope.
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new ActionError(400, "invalid_params");
    }

    const parsed = reportInput.safeParse(body);
    if (!parsed.success) {
      throw new ActionError(400, "invalid_params", parsed.error.issues);
    }

    const created = (await dispatchAction(
      { db: createDb(c.env), kv: c.env.SESSIONS, env: c.env },
      actor,
      "case.create",
      { ...parsed.data, source: "webhook" },
    )) as { id: string; deduped?: true };

    return c.json(
      {
        caseId: created.id,
        ...(created.deduped === true ? { deduped: true } : {}),
      },
      201,
    );
  } catch (error) {
    if (isActionError(error)) {
      return c.json(
        {
          error: error.code,
          ...(error.issues === undefined ? {} : { issues: error.issues }),
        },
        error.status as ContentfulStatusCode,
      );
    }
    throw error;
  }
});
