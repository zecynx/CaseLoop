import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import type { Actor } from "../actions/types";
import type { Database } from "../db/database";
import type { CoreServices } from "./services";

/** Hono environment shared by every core route and middleware. */
export interface AppEnv {
  Bindings: Record<string, unknown>;
  Variables: {
    actor?: Actor;
    tenantId?: string;
    services: CoreServices;
  };
}

/** Builds the runtime services once per request and puts them on the context. */
export function withServices(
  build: (
    bindings: Record<string, unknown>,
  ) => CoreServices | Promise<CoreServices>,
): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("services", await build(c.env));
    await next();
  });
}

export function services(c: Context<AppEnv>): CoreServices {
  const s = c.get("services");
  if (!s) throw new Error("services not initialized");
  return s;
}

export function dbFor(c: Context<AppEnv>): Database {
  return services(c).db;
}
