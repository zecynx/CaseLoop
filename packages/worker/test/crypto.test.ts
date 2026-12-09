/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, it, expect } from "vitest";
import {
  API_TOKEN_PREFIX,
  generateToken,
  hashApiToken,
} from "@caseloop/core/auth/token";
import {
  hashPassword,
  verifyPassword,
} from "../src/adapters/cloudflare/passwords";

describe("crypto", () => {
  it("hashPassword/verifyPassword roundtrip", async () => {
    const h = await hashPassword("pw123456");
    expect(await verifyPassword(h, "pw123456")).toBe(true);
    expect(await verifyPassword(h, "wrong")).toBe(false);
  });
  it("verifyPassword fails closed on malformed hash", async () => {
    await expect(verifyPassword("not-a-hash", "x")).resolves.toBe(false);
  });
  it("generateToken returns 64 hex chars", () => {
    expect(generateToken()).toMatch(/^[0-9a-f]{64}$/);
  });
  it("API_TOKEN_PREFIX yields tokens accepted by the MCP validator", () => {
    expect(API_TOKEN_PREFIX).toBe("cl_");
    expect(`${API_TOKEN_PREFIX}${generateToken()}`).toMatch(/^cl_[0-9a-f]{64}$/);
  });
  it("hashApiToken is sha-256 hex and deterministic", async () => {
    const t = `${API_TOKEN_PREFIX}${generateToken()}`;
    expect(await hashApiToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(t)).toBe(await hashApiToken(t));
  });
});
