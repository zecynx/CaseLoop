import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { dispatchAction } from "../actions";
import type { CaseSeverity } from "../db/schema";
import { ActionError } from "../errors";
import { requireAuth } from "../middleware/auth";
import { type AppEnv, services } from "../runtime/context";
import { actionServices } from "../runtime/services";

// Mirrors case.create's query/description/severity/variant inputs, minus title
// and source: a webhook report is always source="webhook".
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
  variantId: z.string().trim().min(1).max(200).optional(),
  variantKey: z.string().trim().min(1).max(200).optional(),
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

    const s = services(c);
    const created = (await dispatchAction(
      {
        db: s.db,
        services: actionServices(s),
        passwords: s.passwords,
        fetchFn: s.fetchFn,
      },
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
