import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildServices } from "../src/adapters/cloudflare/services";
import type { Env } from "../src/env";

const KEY = "11".repeat(32);

describe("buildServices demo config", () => {
  it("selects PBKDF2 only when DEMO_MODE=true", async () => {
    const demo = buildServices({ ...env, DEMO_MODE: "true", CREDENTIAL_KEY: KEY } as Env);
    expect(demo.config.demoMode).toBe(true);
    expect(await demo.passwords.hash("pw")).toMatch(/^pbkdf2-sha256\$/);

    const normal = buildServices({ ...env, CREDENTIAL_KEY: KEY } as Env);
    expect(normal.config.demoMode).toBe(false);
    expect(await normal.passwords.hash("pw")).toMatch(/^\$argon2/);
  });
});
