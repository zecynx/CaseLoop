export interface McpConfig {
  baseUrl: string;
  token: string;
  /** API prefix: /v1 for A2+ servers, /api for older servers. */
  apiPrefix: string;
  timeoutMs: number;
}

/** API tokens are issued by `token.create` as `cl_...`; MCP accepts `cl_...`. */
export const TOKEN_PATTERN = /^cl_[0-9a-f]{64}$/;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_API_PREFIX = "/v1";

const CONFIG_EXAMPLE = `Example Claude Code / Cursor MCP configuration (this package is
private: build it first, then point node at its dist entrypoint):
{
  "mcpServers": {
    "caseloop": {
      "command": "node",
      "args": ["<absolute-path-to-repo>/packages/mcp/dist/index.js"],
      "env": {
        "CASELOOP_BASE_URL": "https://cases.example.com",
        "CASELOOP_API_TOKEN": "cl_<64 lowercase hex characters>"
      }
    }
  }
}`;

/** Config errors carry setup instructions but never echo credential values. */
function configError(message: string): Error {
  return new Error(`${message}\n\n${CONFIG_EXAMPLE}`);
}

export function loadConfig(env: NodeJS.ProcessEnv): McpConfig {
  const baseUrl = env.CASELOOP_BASE_URL?.trim() ?? "";
  if (baseUrl === "") {
    throw configError("CASELOOP_BASE_URL is required.");
  }
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
  } catch {
    throw configError(
      "CASELOOP_BASE_URL must be a valid http(s) URL, for example https://cases.example.com.",
    );
  }

  const token = env.CASELOOP_API_TOKEN?.trim() ?? "";
  if (!TOKEN_PATTERN.test(token)) {
    throw configError(
      "CASELOOP_API_TOKEN is missing or invalid (expected ^cl_[0-9a-f]{64}$).",
    );
  }

  const rawPrefix = env.CASELOOP_API_PREFIX?.trim() ?? "";
  const apiPrefix = rawPrefix === "" ? DEFAULT_API_PREFIX : rawPrefix;
  if (!apiPrefix.startsWith("/")) {
    throw configError(
      "CASELOOP_API_PREFIX must start with '/', for example /v1 or /api.",
    );
  }

  const rawTimeout = env.CASELOOP_TIMEOUT_MS?.trim() ?? "";
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== "") {
    const parsed = Number(rawTimeout);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw configError(
        "CASELOOP_TIMEOUT_MS must be a positive integer number of milliseconds.",
      );
    }
    timeoutMs = parsed;
  }

  return { baseUrl, token, apiPrefix, timeoutMs };
}
