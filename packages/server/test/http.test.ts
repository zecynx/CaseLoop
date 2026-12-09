import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSessionStore,
  ensureSessionSchema,
} from "../src/adapters/sessions";
import type { ServerConfig } from "../src/config";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "../src/db/sqlite";
import { createHttpApp } from "../src/http/app";
import { buildRuntime } from "../src/runtime/services";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));

function testConfig(): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    databasePath: ":memory:",
    migrationsDir: MIGRATIONS,
    staticDir: "",
    cookieSecure: true,
    queueConcurrency: 2,
  };
}

let dir: string;
let staticDir: string;
let sqlite: SqliteDatabase;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "caseloop-http-"));
  staticDir = join(dir, "static");
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(
    join(staticDir, "index.html"),
    '<!doctype html><div id="root">CaseLoop SPA</div>',
  );
  writeFileSync(join(staticDir, "assets", "app.js"), "console.log('app')");

  sqlite = openDatabase(join(dir, "http.db"));
  migrateDatabase(sqlite.db, MIGRATIONS);
  ensureSessionSchema(sqlite.raw);
});

afterEach(() => {
  sqlite.raw.close();
  rmSync(dir, { recursive: true, force: true });
});

function createApp() {
  const { services } = buildRuntime(
    testConfig(),
    sqlite.db,
    createSessionStore(sqlite.raw),
  );
  return createHttpApp({ services, staticDir });
}

describe("node http app", () => {
  it("serves API before static files and keeps unknown API paths JSON-free of SPA", async () => {
    const app = createApp();

    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('app')");

    const spa = await app.request("/cases/123");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("CaseLoop SPA");

    const unknown = await app.request("/api/nope");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("application/json");
    expect(await unknown.json()).toEqual({ error: "not_found" });
  });

  it("mirrors the same protection on the versioned /v1 surface", async () => {
    const app = createApp();

    const health = await app.request("/v1/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const unknown = await app.request("/v1/nope");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("application/json");
    const body = await unknown.json();
    expect(body).toEqual({ error: "not_found" });
    expect(JSON.stringify(body)).not.toContain("CaseLoop SPA");
  });

  it("serves index.html for the root and nested SPA routes", async () => {
    const app = createApp();

    for (const path of ["/", "/dashboard", "/cases/123/rounds/1"]) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("CaseLoop SPA");
    }
  });
});
