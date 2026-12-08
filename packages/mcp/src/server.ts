import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ActionMeta as ClientActionMeta } from "@caseloop/api-client";
import type { ApiClient } from "./client.js";
import { jsonSchemaToZodShape, type JsonSchemaObject } from "./convert.js";
import { toErrorResult } from "./result.js";

interface ActionMeta
  extends Omit<ClientActionMeta, "inputJsonSchema"> {
  inputJsonSchema: JsonSchemaObject;
}

function isActionMeta(value: unknown): value is ActionMeta {
  if (value === null || typeof value !== "object") return false;
  const action = value as Record<string, unknown>;
  return (
    typeof action.name === "string" &&
    action.name !== "" &&
    typeof action.description === "string" &&
    action.inputJsonSchema !== null &&
    typeof action.inputJsonSchema === "object"
  );
}

async function loadCatalog(client: ApiClient): Promise<ActionMeta[]> {
  const actions = await client.meta();
  const valid: ActionMeta[] = [];
  for (const action of actions) {
    if (isActionMeta(action)) {
      valid.push(action);
    } else {
      console.warn(
        "[caseloop-mcp] skipping malformed action metadata from /actions/meta",
      );
    }
  }
  return valid;
}

/** Each worker action becomes a `cl_<name_with_underscores>` MCP tool. */
export async function buildServer(client: ApiClient): Promise<McpServer> {
  const server = new McpServer({ name: "caseloop", version: "0.1.0" });
  const actions = await loadCatalog(client);

  for (const action of actions) {
    server.registerTool(
      `cl_${action.name.replace(/\./g, "_")}`,
      {
        description: action.description,
        inputSchema: jsonSchemaToZodShape(action.inputJsonSchema),
      },
      async (args) => {
        try {
          const output = await client.request(action.name, args);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(output ?? null),
              },
            ],
          };
        } catch (error) {
          return toErrorResult(error);
        }
      },
    );
  }

  return server;
}
