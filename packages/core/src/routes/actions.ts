import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { dispatchAction, listActions } from "../actions";
import { DEMO_ACCOUNT_IDS, DEMO_GUARDED_ACTIONS } from "../demo/constants";
import { isDemoMode } from "../demo/gate";
import { ActionError } from "../errors";
import { requireAuth } from "../middleware/auth";
import { tenantScope } from "../middleware/tenant";
import { type AppEnv, services } from "../runtime/context";
import { actionServices } from "../runtime/services";

/** ActionError across duplicated bundles: fall back to the constructor name. */
function isActionError(error: unknown): error is ActionError {
  if (error instanceof ActionError) return true;
  return error instanceof Error && error.constructor.name === "ActionError";
}

export const actionRoutes = new Hono<AppEnv>();

type ActionCatalog = ReturnType<typeof listActions>;

interface ActionMeta {
  name: string;
  description: string;
  inputJsonSchema: unknown;
  permission: ActionCatalog[number]["permission"];
  trustDefault: "auto" | "confirm";
}

/**
 * Converts the action registry into the MCP-facing catalog. A single action
 * with an input schema that cannot be represented as JSON Schema must not take
 * down the whole endpoint (the MCP bridge relies on it): skip that action and
 * warn, keep every other action available.
 */
function buildActionMeta(actions: ActionCatalog): ActionMeta[] {
  const metas: ActionMeta[] = [];
  for (const {
    name,
    description,
    input,
    permission,
    trustDefault,
  } of actions) {
    try {
      metas.push({
        name,
        description,
        inputJsonSchema: z.toJSONSchema(input, { io: "input" }),
        permission,
        trustDefault,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`actions/meta: skipping action "${name}": ${reason}`);
    }
  }
  return metas;
}

/**
 * Machine-readable action catalog for the MCP bridge. Any authenticated actor
 * may read it; authorization still happens when the action is dispatched.
 * `io: "input"` keeps defaulted fields optional, matching what callers send.
 */
actionRoutes.get("/meta", requireAuth, (c) => {
  return c.json({ actions: buildActionMeta(listActions()) });
});

actionRoutes.post("/:name", requireAuth, tenantScope, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const actionName = c.req.param("name");
  if (
    isDemoMode(services(c).config) &&
    actor.userId !== null &&
    DEMO_ACCOUNT_IDS.has(actor.userId) &&
    DEMO_GUARDED_ACTIONS.has(actionName)
  ) {
    return c.json({ error: "demo_guarded" }, 403);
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

    const s = services(c);
    const output = await dispatchAction(
      {
        db: s.db,
        services: actionServices(s),
        passwords: s.passwords,
        fetchFn: s.fetchFn,
      },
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
