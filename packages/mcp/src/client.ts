/**
 * Stable import site for the MCP package's HTTP layer. Transport, errors and
 * resource methods live in @caseloop/api-client so the CLI and MCP share one
 * client contract.
 */
export { ApiError, createClient } from "@caseloop/api-client";
export type { CaseLoopClient as ApiClient } from "@caseloop/api-client";
