import { describe, expect, it, vi } from "vitest";
import {
  createDemoPasswordHasher,
  selectPasswordHasher,
} from "../src/auth/password-hasher";

const demo = createDemoPasswordHasher();

describe("demo password hasher", () => {
  it("round-trips demo2026 with PBKDF2-SHA256/1000", async () => {
    const hash = await demo.hash("demo2026");
    expect(hash).toMatch(/^pbkdf2-sha256\$1000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    await expect(demo.verify(hash, "demo2026")).resolves.toBe(true);
    await expect(demo.verify(hash, "wrong")).resolves.toBe(false);
  });

  it("fails closed on malformed and over-range hashes", async () => {
    await expect(demo.verify("pbkdf2-sha256$1001$zz$zz", "x")).resolves.toBe(false);
    await expect(
      demo.verify(`pbkdf2-sha256$10001$${"11".repeat(16)}$${"11".repeat(32)}`, "x"),
    ).resolves.toBe(false);
  });

  it("delegates only argon2-prefixed hashes to the legacy verifier", async () => {
    const legacyVerify = vi.fn(async () => true);
    const hasher = createDemoPasswordHasher({ legacyVerify });
    await expect(hasher.verify("$argon2id$v=19$...", "pw")).resolves.toBe(true);
    expect(legacyVerify).toHaveBeenCalledOnce();
    await expect(hasher.verify("plain", "pw")).resolves.toBe(false);
  });
});

it("selects the strong hasher only when demo mode is off", () => {
  const strong = { hash: vi.fn(), verify: vi.fn() };
  expect(selectPasswordHasher(false, strong)).toBe(strong);
  expect(selectPasswordHasher(true, strong)).not.toBe(strong);
});
