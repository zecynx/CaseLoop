import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config";
import { startServer, type RunningServer } from "../src/runtime/bootstrap";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));
// Test-only 32-byte key material; never asserted in a response.
const HEX_KEY = "0123456789abcdef".repeat(4);

let dir: string;
let server: RunningServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "caseloop-pipeline-"));
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function stubFetch(items: unknown[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ items }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

function testConfig(): ServerConfig {
  const staticDir = join(dir, "static");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html>pipeline");
  return {
    port: 0,
    host: "127.0.0.1",
    databasePath: join(dir, "caseloop.db"),
    migrationsDir: MIGRATIONS,
    staticDir,
    credentialKey: HEX_KEY,
    cookieSecure: true,
    queueConcurrency: 2,
  };
}

async function register(url: string): Promise<string> {
  const response = await fetch(`${url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Pipeline",
      email: "pipeline@example.com",
      password: "12345678",
    }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

async function action(
  url: string,
  cookie: string,
  name: string,
  input: unknown,
): Promise<Response> {
  return fetch(`${url}/api/actions/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(input),
  });
}

interface TimelineEvent {
  kind: string;
  payload?: { type?: string };
}

describe("durable pipeline", () => {
  it("runs case.create -> enrich through the durable queue", async () => {
    server = await startServer(testConfig(), {
      fetchFn: stubFetch([{ id: "item-1", title: "Item One" }]),
    });

    const cookie = await register(server.url);

    const connector = await action(server.url, cookie, "connector.create", {
      name: "Pipeline search",
      type: "generic",
      endpoint: "https://search.example.com",
      authConfig: { type: "header", name: "X-API-Key", value: "secret" },
      requestTpl: {
        method: "GET",
        path: "/search",
        headers: {},
        queryParams: { q: "{{query}}", size: "{{size}}" },
        body: null,
      },
      responseMap: {
        items: "$.items",
        fields: { item_id: "$.id", title: "$.title" },
      },
    });
    expect(connector.status).toBe(200);

    const created = await action(server.url, cookie, "case.create", {
      query: "wireless earbuds",
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };

    const deadline = Date.now() + 5_000;
    let events: TimelineEvent[] = [];
    while (Date.now() < deadline) {
      const response = await action(server.url, cookie, "case.get", { id });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { events?: TimelineEvent[] };
      events = body.events ?? [];

      const hasEnrichment = events.some(
        (event) =>
          event.kind === "evidence" && event.payload?.type === "enrichment",
      );
      const hasSnapshot = events.some((event) => event.kind === "snapshot");
      if (hasEnrichment && hasSnapshot) {
        expect(
          events.find(
            (event) =>
              event.kind === "evidence" &&
              event.payload?.type === "enrichment",
          ),
        ).toBeDefined();
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(
      `enrichment did not complete within 5s; last timeline: ${JSON.stringify(events)}`,
    );
  });
});
