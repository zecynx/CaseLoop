/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DrizzleQueryError as RealDrizzleQueryError } from "drizzle-orm/errors";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { auditLogs } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import {
  ActionError,
  defineAction,
  type Actor,
} from "@caseloop/core/actions/types";
import { registerAction } from "@caseloop/core/actions/registry";
import { dispatchAction } from "@caseloop/core/actions/dispatch";
import { app, sanitizeError } from "../src/index";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const base = { db, services: {}, passwords: passwordHasher };

// Test-only mounts for the global onError envelope. Hono builds its matcher on
// the first request, so these must be registered before any test runs.
const envelopeLeak = "leak-me-secret-detail";
const envelopeDrizzleSecret = "route-token-hash-should-not-leak";
app.get("/__test/throw", () => {
  throw new Error(envelopeLeak);
});
app.get("/__test/throw-drizzle", () => {
  throw new RealDrizzleQueryError("select 1", [envelopeDrizzleSecret]);
});

// Test fixtures: production actions live in src/actions/index.ts and register
// themselves there. These echo actions are registered only for this suite so
// the command layer can be exercised without domain modules.
const echoInput = z.object({
  note: z.string(),
  password: z.string().optional(),
});

type EchoPayload = z.infer<typeof echoInput>;

registerAction(
  defineAction<EchoPayload, EchoPayload>({
    name: "echo.public",
    description: "Echo input without authentication.",
    input: echoInput,
    permission: { kind: "public" },
    trustDefault: "auto",
    audit: { entity: "test" },
    handler: async (_ctx, input) => input,
  }),
);

registerAction(
  defineAction<EchoPayload, EchoPayload>({
    name: "echo.admin",
    description: "Echo input for tenant administrators.",
    input: echoInput,
    permission: { kind: "role", roles: ["tenant_admin"], sessionOnly: true },
    trustDefault: "confirm",
    audit: {
      entity: "test",
      entityId: (out) => (typeof out.note === "string" ? out.note : null),
    },
    handler: async (_ctx, input) => input,
  }),
);

const adminActor: Actor = {
  type: "user",
  userId: "user-admin",
  tenantId: "tenant-1",
  role: "tenant_admin",
  authMethod: "session",
  scopes: ["*"],
};

const anonymousActor: Actor = {
  type: "system",
  userId: null,
  tenantId: "",
  role: null,
  authMethod: "system",
  scopes: ["*"],
};

const viewerActor: Actor = { ...adminActor, role: "viewer" };

const tokenActor: Actor = {
  ...adminActor,
  type: "token",
  authMethod: "token",
};

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
});

describe("dispatchAction", () => {
  it("unknown action → 404 unknown_action", async () => {
    await expect(
      dispatchAction(base, adminActor, "nope", {}),
    ).rejects.toMatchObject({ status: 404, code: "unknown_action" });
  });

  it("invalid input → 400 invalid_params with issues", async () => {
    await expect(
      dispatchAction(base, adminActor, "echo.admin", { wrong: 1 }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_params",
      issues: expect.any(Array),
    });
  });

  it("null role on role action → 401 unauthorized; viewer → 403 forbidden", async () => {
    await expect(
      dispatchAction(base, anonymousActor, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    await expect(
      dispatchAction(base, viewerActor, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("token actor on sessionOnly action → 403 session_required", async () => {
    await expect(
      dispatchAction(base, tokenActor, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 403, code: "session_required" });
  });

  it("success returns handler output and writes redacted audit row", async () => {
    const out = await dispatchAction(base, adminActor, "echo.admin", {
      note: "x",
      password: "secret1",
    });
    expect(out).toEqual({ note: "x", password: "secret1" });

    const rows = await db.select().from(auditLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("echo.admin");
    expect(rows[0].entity).toBe("test");
    expect(rows[0].entityId).toBe("x");
    expect(rows[0].tenantId).toBe("tenant-1");
    expect(rows[0].userId).toBe("user-admin");
    expect(rows[0].detail).not.toContain("secret1");
    expect(rows[0].detail).toContain("[redacted]");
  });

  it("audit write failure is swallowed and does not fail the action", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "insert") {
          return () => {
            throw new Error("audit store down");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;

    await expect(
      dispatchAction(
        { db: brokenDb, services: {}, passwords: passwordHasher },
        adminActor,
        "echo.admin",
        { note: "x" },
      ),
    ).resolves.toEqual({ note: "x" });

    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("sanitizeError", () => {
  it("strips DrizzleQueryError bound params", () => {
    const secret = "token-hash-should-not-leak";
    const err = new RealDrizzleQueryError("insert into api_tokens ...", [
      secret,
    ]);

    const sanitized = JSON.stringify(sanitizeError(err));
    expect(sanitized).not.toContain(secret);
    expect(sanitized).toContain("[redacted]");
  });

  it("detects DrizzleQueryError across duplicated bundles by constructor name", () => {
    const secret = "duplicate-bundle-secret";
    class DrizzleQueryError extends Error {
      query = "select 1";
      params = [secret];

      constructor() {
        super(`Failed query: select 1\nparams: ${secret}`);
      }
    }

    const duplicate = new DrizzleQueryError();
    expect(duplicate.constructor.name).toBe("DrizzleQueryError");
    expect(duplicate).toBeInstanceOf(Error);
    const sanitized = JSON.stringify(sanitizeError(duplicate));
    expect(sanitized).not.toContain(secret);
  });

  it("passes non-Drizzle errors through unchanged", () => {
    const err = new Error("plain");
    expect(sanitizeError(err)).toBe(err);
  });
});

describe("global error envelope", () => {
  it("returns 500 internal_server_error without leaking details", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await app.request("https://example.com/__test/throw");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "internal_server_error" });
    expect(JSON.stringify(body)).not.toContain(envelopeLeak);
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("sanitizes DrizzleQueryError before logging and still returns 500", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await app.request("https://example.com/__test/throw-drizzle");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_server_error" });

    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(envelopeDrizzleSecret);

    errorSpy.mockRestore();
  });
});

describe("ActionError", () => {
  it("carries status, code and optional issues", () => {
    const err = new ActionError(400, "invalid_params", [{ path: ["x"] }]);
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_params");
    expect(err.issues).toEqual([{ path: ["x"] }]);
    expect(err).toBeInstanceOf(Error);
  });
});
