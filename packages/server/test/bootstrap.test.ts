import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config";
import { startServer } from "../src/runtime/bootstrap";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));

let dir: string;
let config: ServerConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "caseloop-bootstrap-"));
  const staticDir = join(dir, "static");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html>boot");
  config = {
    port: 0,
    host: "127.0.0.1",
    databasePath: join(dir, "caseloop.db"),
    migrationsDir: MIGRATIONS,
    staticDir,
    cookieSecure: true,
    queueConcurrency: 2,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function register(url: string, name: string, email: string): Promise<Response> {
  return fetch(`${url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, email, password: "12345678" }),
  });
}

describe("startServer", () => {
  it("starts from an empty database, serves setup and accepts the first registration", async () => {
    const server = await startServer(config);

    try {
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

      const setup = await fetch(`${server.url}/api/setup/status`);
      expect(setup.status).toBe(200);
      expect(await setup.json()).toEqual({ needsSetup: true });

      const registered = await register(server.url, "A", "a@example.com");
      expect(registered.status).toBe(200);
      expect(registered.headers.get("set-cookie")).toContain("Secure");

      const after = await fetch(`${server.url}/api/setup/status`);
      expect(await after.json()).toEqual({ needsSetup: false });
    } finally {
      await server.close();
    }
  });

  it("omits Secure from the session cookie when COOKIE_SECURE=false", async () => {
    const server = await startServer({ ...config, cookieSecure: false });

    try {
      const registered = await register(server.url, "B", "b@example.com");
      expect(registered.status).toBe(200);
      expect(registered.headers.get("set-cookie")).not.toContain("Secure");
    } finally {
      await server.close();
    }
  });

  it("closes the http server and database idempotently", async () => {
    const server = await startServer(config);

    await server.close();
    await expect(server.close()).resolves.toBeUndefined();
    await expect(fetch(`${server.url}/api/health`)).rejects.toThrow();
  });
});
