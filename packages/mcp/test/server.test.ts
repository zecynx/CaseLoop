import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/client.js";
import type { McpConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

const config: McpConfig = {
  baseUrl: "https://cases.example.com",
  token: `cl_${"b".repeat(64)}`,
  timeoutMs: 1_000,
};

const catalog = {
  actions: [
    {
      name: "case.list",
      description: "List search bad cases in the current tenant.",
      inputJsonSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["new", "closed"] },
        },
        required: [],
      },
      permission: { kind: "public" },
      trustDefault: "auto",
    },
    {
      name: "case.get",
      description: "Get one case.",
      inputJsonSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      permission: { kind: "public" },
      trustDefault: "auto",
    },
    {
      name: "snapshot.list",
      description: "List snapshots.",
      inputJsonSchema: { type: "object", properties: {}, required: [] },
      permission: { kind: "public" },
      trustDefault: "auto",
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (method === "GET" && url.endsWith("/api/actions/meta")) {
      return jsonResponse(catalog);
    }
    if (method === "POST" && url.endsWith("/api/actions/case.list")) {
      return jsonResponse({ rows: [] });
    }
    if (method === "POST" && url.endsWith("/api/actions/case.get")) {
      return jsonResponse({ error: "unknown_action" }, 404);
    }
    if (method === "POST" && url.endsWith("/api/actions/snapshot.list")) {
      const abort = new Error("aborted");
      abort.name = "AbortError";
      throw abort;
    }
    return jsonResponse({ error: "not_found" }, 404);
  });
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? "";
}

describe("mcp server generation", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function connect() {
    const client = new ApiClient(config, fakeFetch() as unknown as typeof fetch);
    const server = await buildServer(client);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-client", version: "0.0.0" });

    await Promise.all([
      server.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);
    close = async () => {
      await mcpClient.close();
      await server.close();
    };
    return mcpClient;
  }

  it("registers cl_case_list from meta and maps worker error envelope", async () => {
    const client = await connect();

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["cl_case_list", "cl_case_get", "cl_snapshot_list"]),
    );
    expect(
      tools.tools.find((tool) => tool.name === "cl_case_list")?.description,
    ).toBe("List search bad cases in the current tenant.");

    const ok = await client.callTool({
      name: "cl_case_list",
      arguments: { status: "new" },
    });
    expect(textOf(ok)).toBe(JSON.stringify({ rows: [] }));
    expect(ok.isError).toBeUndefined();

    const failed = await client.callTool({
      name: "cl_case_get",
      arguments: { id: "missing" },
    });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toBe("error: unknown_action (HTTP 404)");
  });

  it("maps aborted transport calls to error: timeout", async () => {
    const client = await connect();

    const timedOut = await client.callTool({
      name: "cl_snapshot_list",
      arguments: {},
    });
    expect(timedOut.isError).toBe(true);
    expect(textOf(timedOut)).toBe("error: timeout");
  });
});
