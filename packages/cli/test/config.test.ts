import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  configPath,
  DEFAULT_API_PREFIX,
  DEFAULT_TIMEOUT_MS,
  readConfigFile,
  redactToken,
  resolveConfig,
  writeConfigFile,
} from "../src/config.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "cl-config-"));
}

describe("config", () => {
  it("resolves flags over env over file", () => {
    const config = resolveConfig({
      flags: { baseUrl: "https://flag" },
      env: { CASELOOP_BASE_URL: "https://env", CASELOOP_API_TOKEN: "cl_env" },
      file: { baseUrl: "https://file", token: "cl_file" },
    });
    expect(config.baseUrl).toBe("https://flag");
    expect(config.token).toBe("cl_env");
  });

  it("falls back to file values and defaults the prefix and timeout", () => {
    const config = resolveConfig({
      env: {},
      file: {
        baseUrl: "https://file",
        token: "cl_file",
        apiPrefix: "/api",
        timeoutMs: 500,
      },
    });
    expect(config).toEqual({
      baseUrl: "https://file",
      token: "cl_file",
      apiPrefix: "/api",
      timeoutMs: 500,
    });

    expect(resolveConfig({})).toEqual({
      baseUrl: "",
      token: "",
      apiPrefix: DEFAULT_API_PREFIX,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    expect(DEFAULT_API_PREFIX).toBe("/v1");
    expect(DEFAULT_TIMEOUT_MS).toBe(10_000);
  });

  it("lets flags override a file timeout and accepts an env timeout", () => {
    expect(
      resolveConfig({
        flags: { timeout: "2500" },
        env: { CASELOOP_TIMEOUT_MS: "1000" },
        file: { timeoutMs: 500 },
      }).timeoutMs,
    ).toBe(2500);

    expect(
      resolveConfig({ env: { CASELOOP_TIMEOUT_MS: "750" } }).timeoutMs,
    ).toBe(750);
  });

  it("redacts tokens from errors", () => {
    expect(redactToken("failed with cl_secret", "cl_secret")).toBe(
      "failed with <redacted>",
    );
    expect(redactToken("no token here", "")).toBe("no token here");
    expect(redactToken("leak cl_aaaaaaaaaaaaaaaa", "")).toBe(
      "leak <redacted>",
    );
  });

  it("honors XDG_CONFIG_HOME and falls back to ~/.config", () => {
    expect(configPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/me")).toBe(
      "/xdg/caseloop/config.json",
    );
    expect(configPath({}, "/home/me")).toBe(
      "/home/me/.config/caseloop/config.json",
    );
    expect(
      configPath({ XDG_CONFIG_HOME: "  " }, "/home/me"),
    ).toBe("/home/me/.config/caseloop/config.json");
  });

  it("writes config with owner-only permissions", () => {
    const path = join(tempDir(), "nested", "config.json");
    writeConfigFile(path, {
      baseUrl: "https://cl.example.com",
      token: "cl_secret",
    });

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      baseUrl: "https://cl.example.com",
      token: "cl_secret",
    });
    expect(readConfigFile(path).token).toBe("cl_secret");
  });

  it("treats a missing config file as empty", () => {
    expect(readConfigFile(join(tempDir(), "missing.json"))).toEqual({});
  });

  it("rejects invalid timeout and api prefix values", () => {
    expect(() => resolveConfig({ flags: { timeout: "soon" } })).toThrow(
      ConfigError,
    );
    expect(() => resolveConfig({ flags: { timeout: "0" } })).toThrow(
      ConfigError,
    );
    expect(() =>
      resolveConfig({ env: { CASELOOP_API_PREFIX: "v1" } }),
    ).toThrow(ConfigError);
  });
});
