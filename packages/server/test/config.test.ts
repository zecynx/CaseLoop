import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("applies defaults and only literal false disables Secure cookies", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      port: 3000,
      host: "0.0.0.0",
      databasePath: "./data/caseloop.db",
      migrationsDir: "../core/drizzle",
      staticDir: "../web/dist",
      cookieSecure: true,
      queueConcurrency: 2,
    });
    expect(loadConfig({ COOKIE_SECURE: "false" }).cookieSecure).toBe(false);
    expect(loadConfig({ COOKIE_SECURE: "0" }).cookieSecure).toBe(true);
    expect(loadConfig({ COOKIE_SECURE: "FALSE" }).cookieSecure).toBe(true);
  });

  it("rejects invalid PORT and QUEUE_CONCURRENCY", () => {
    expect(() => loadConfig({ PORT: "nope" })).toThrow();
    expect(() => loadConfig({ QUEUE_CONCURRENCY: "0" })).toThrow();
    expect(() => loadConfig({ QUEUE_CONCURRENCY: "many" })).toThrow();
  });

  it("reads overrides from the environment", () => {
    const config = loadConfig({
      PORT: "8080",
      HOST: "127.0.0.1",
      DATABASE_PATH: "/data/caseloop.db",
      MIGRATIONS_DIR: "/app/drizzle",
      STATIC_DIR: "/app/public",
      CREDENTIAL_KEY: "ck",
      COOKIE_SECURE: "false",
      QUEUE_CONCURRENCY: "5",
    });
    expect(config).toMatchObject({
      port: 8080,
      host: "127.0.0.1",
      databasePath: "/data/caseloop.db",
      migrationsDir: "/app/drizzle",
      staticDir: "/app/public",
      credentialKey: "ck",
      cookieSecure: false,
      queueConcurrency: 5,
    });
  });

  it("leaves credentialKey unset when empty", () => {
    expect(loadConfig({}).credentialKey).toBeUndefined();
    expect(loadConfig({ CREDENTIAL_KEY: "" }).credentialKey).toBeUndefined();
  });
});
