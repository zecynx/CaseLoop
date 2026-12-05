import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiError } from "./client.js";

/**
 * Worker errors keep the M1 envelope vocabulary: `error: <code> (HTTP <status>)`.
 * Transport failures have no status, so they are just `error: <code>`.
 */
export function formatError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.status > 0
      ? `error: ${error.code} (HTTP ${error.status})`
      : `error: ${error.code}`;
  }
  return "error: request_failed";
}

export function toErrorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: formatError(error) }],
  };
}
