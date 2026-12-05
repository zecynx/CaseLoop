import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { dispatchAction } from "../actions";
import { ActionError } from "../actions/types";
import { createDb } from "../db/client";
import { requireAuth, type AppEnv } from "../middleware/auth";
import { tenantScope } from "../middleware/tenant";

/** ActionError across duplicated bundles: fall back to the constructor name. */
function isActionError(error: unknown): error is ActionError {
  if (error instanceof ActionError) return true;
  return error instanceof Error && error.constructor.name === "ActionError";
}

export const actionRoutes = new Hono<AppEnv>();

actionRoutes.post("/:name", requireAuth, tenantScope, async (c) => {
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

    const output = await dispatchAction(
      { db: createDb(c.env), kv: c.env.SESSIONS, env: c.env },
      actor,
      c.req.param("name"),
      body,
    );
    return c.json(output);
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
