import { describe, expect, it } from "vitest";
import {
  DEFAULT_TIMEOUT_MS,
  loadConfig,
  TOKEN_PATTERN,
} from "../src/config.js";

const VALID_TOKEN = `cl_${"a".repeat(64)}`;

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    CASELOOP_BASE_URL: "https://cases.example.com",
    CASELOOP_API_TOKEN: VALID_TOKEN,
    ...overrides,
  };
}

describe("mcp config", () => {
  it("parses env values and defaults the timeout and api prefix", () => {
    expect(loadConfig(env())).toEqual({
      baseUrl: "https://cases.example.com",
      token: VALID_TOKEN,
      apiPrefix: "/v1",
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    expect(DEFAULT_TIMEOUT_MS).toBe(10_000);
  });

  it("accepts an explicit api prefix", () => {
    expect(loadConfig(env({ CASELOOP_API_PREFIX: "/api" })).apiPrefix).toBe(
      "/api",
    );
  });

  it("accepts an explicit positive timeout", () => {
    expect(loadConfig(env({ CASELOOP_TIMEOUT_MS: "2500" })).timeoutMs).toBe(
      2500,
    );
  });

  it("rejects bad token format and never echoes it in the error", () => {
    const badToken = "cl_not-a-valid-token";
    expect(TOKEN_PATTERN.test(badToken)).toBe(false);

    let message = "";
    try {
      loadConfig(env({ CASELOOP_API_TOKEN: badToken }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("CASELOOP_API_TOKEN");
    expect(message).toContain("mcpServers");
    expect(message).not.toContain(badToken);
  });

  it("requires a base url and includes a config example without the token", () => {
    let message = "";
    try {
      loadConfig(env({ CASELOOP_BASE_URL: undefined }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("CASELOOP_BASE_URL");
    expect(message).toContain("Claude Code / Cursor");
    expect(message).not.toContain(VALID_TOKEN);
  });

  it("rejects a malformed timeout", () => {
    expect(() => loadConfig(env({ CASELOOP_TIMEOUT_MS: "soon" }))).toThrow(
      /CASELOOP_TIMEOUT_MS/,
    );
  });
});
