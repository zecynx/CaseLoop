/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import {
  createSession,
  readSession,
  readSessionWithRenewal,
  destroySession,
} from "@caseloop/core/auth/session";
import type { Env } from "../src/env";

const kv = (env as unknown as Env).SESSIONS;

describe("session", () => {
  it("create → read roundtrip", async () => {
    const token = await createSession(kv, { userId: "u1", tenantId: "t1" });
    const s = await readSession(kv, token);
    expect(s?.userId).toBe("u1");
    expect(s?.tenantId).toBe("t1");
  });
  it("read unknown token returns null", async () => {
    expect(await readSession(kv, "nope")).toBeNull();
  });
  it("renewal is throttled within an hour", async () => {
    const token = await createSession(kv, { userId: "u1", tenantId: "t1" });
    const a = await readSessionWithRenewal(kv, token);
    const b = await readSessionWithRenewal(kv, token);
    expect(a?.renewed).toBe(true);
    expect(b?.renewed).toBe(false); // 节流：1h 内不重复写
  });
  it("destroy removes the session", async () => {
    const token = await createSession(kv, { userId: "u1", tenantId: "t1" });
    await destroySession(kv, token);
    expect(await readSession(kv, token)).toBeNull();
  });
});
