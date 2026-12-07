import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read drizzle-kit generated migrations so tests can apply them to D1.
  const migrations = await readD1Migrations(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../core/drizzle",
    ),
  );

  return {
    // Argon2 hashing is deliberately expensive; the 5s default is too tight
    // for auth-heavy suites under the workers pool.
    test: { testTimeout: 30_000 },
    plugins: [
      cloudflareTest({
        // Tests must never open a remote proxy session to Cloudflare.
        remoteBindings: false,
        wrangler: {
          configPath: "./wrangler.toml",
        },
        miniflare: {
          // Test-only binding consumed by test setup via applyD1Migrations.
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
  };
});
