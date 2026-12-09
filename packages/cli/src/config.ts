import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_API_PREFIX = "/v1";
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Configuration problems are usage errors: they exit with code 2. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Shape persisted in ~/.config/caseloop/config.json. */
export interface StoredConfig {
  baseUrl?: string;
  token?: string;
  apiPrefix?: string;
  timeoutMs?: number;
}

/** Values supplied by command-line flags. */
export interface ConfigFlags {
  baseUrl?: string;
  token?: string;
  apiPrefix?: string;
  timeout?: string | number;
}

export interface ResolvedConfig {
  baseUrl: string;
  token: string;
  apiPrefix: string;
  timeoutMs: number;
}

type Env = Record<string, string | undefined>;

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function firstDefined(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const cleaned = clean(value);
    if (cleaned !== undefined) return cleaned;
  }
  return undefined;
}

function parseTimeout(raw: string | number | undefined): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw <= 0) {
      throw new ConfigError("timeout must be a positive integer number of milliseconds.");
    }
    return raw;
  }
  const text = raw.trim();
  if (text === "") return DEFAULT_TIMEOUT_MS;
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(
      "CASELOOP_TIMEOUT_MS / --timeout must be a positive integer number of milliseconds.",
    );
  }
  return parsed;
}

/** Flags override env, which overrides file values. */
export function resolveConfig(input: {
  flags?: ConfigFlags;
  env?: Env;
  file?: StoredConfig;
}): ResolvedConfig {
  const flags = input.flags ?? {};
  const env = input.env ?? {};
  const file = input.file ?? {};

  const baseUrl =
    firstDefined(flags.baseUrl, env.CASELOOP_BASE_URL, file.baseUrl) ?? "";
  const token =
    firstDefined(flags.token, env.CASELOOP_API_TOKEN, file.token) ?? "";

  const apiPrefix =
    firstDefined(flags.apiPrefix, env.CASELOOP_API_PREFIX, file.apiPrefix) ??
    DEFAULT_API_PREFIX;
  if (!apiPrefix.startsWith("/")) {
    throw new ConfigError(
      "CASELOOP_API_PREFIX / --api-prefix must start with '/', for example /v1 or /api.",
    );
  }

  const timeoutMs = parseTimeout(
    flags.timeout ?? clean(env.CASELOOP_TIMEOUT_MS) ?? file.timeoutMs,
  );

  return { baseUrl, token, apiPrefix, timeoutMs };
}

/** `$XDG_CONFIG_HOME/caseloop/config.json` or `~/.config/caseloop/config.json`. */
export function configPath(env: Env = process.env, home = osHomedir()): string {
  const xdg = clean(env.XDG_CONFIG_HOME);
  return xdg === undefined
    ? join(home, ".config", "caseloop", "config.json")
    : join(xdg, "caseloop", "config.json");
}

export function readConfigFile(path: string): StoredConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigError(
      `cannot read config file ${path}: ${(error as Error).message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(`config file ${path} is not valid JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`config file ${path} must contain a JSON object.`);
  }

  const source = parsed as Record<string, unknown>;
  const config: StoredConfig = {};
  if (source.baseUrl !== undefined) {
    if (typeof source.baseUrl !== "string") {
      throw new ConfigError(`config file ${path}: baseUrl must be a string.`);
    }
    config.baseUrl = source.baseUrl;
  }
  if (source.token !== undefined) {
    if (typeof source.token !== "string") {
      throw new ConfigError(`config file ${path}: token must be a string.`);
    }
    config.token = source.token;
  }
  if (source.apiPrefix !== undefined) {
    if (typeof source.apiPrefix !== "string") {
      throw new ConfigError(`config file ${path}: apiPrefix must be a string.`);
    }
    config.apiPrefix = source.apiPrefix;
  }
  if (source.timeoutMs !== undefined) {
    if (
      typeof source.timeoutMs !== "number" ||
      !Number.isInteger(source.timeoutMs) ||
      source.timeoutMs <= 0
    ) {
      throw new ConfigError(
        `config file ${path}: timeoutMs must be a positive integer.`,
      );
    }
    config.timeoutMs = source.timeoutMs;
  }
  return config;
}

/** Writes the config file with owner-only (0600) permissions. */
export function writeConfigFile(path: string, config: StoredConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(path, body, { mode: 0o600 });
  // writeFileSync keeps an existing file's mode; enforce 0600 every time.
  chmodSync(path, 0o600);
}

/** Replaces the configured token and any token-shaped secret with a marker. */
export function redactToken(text: string, token: string): string {
  const redacted =
    token === "" ? text : text.split(token).join("<redacted>");
  return redacted.replace(/cl_[0-9a-f]{16,}/g, "<redacted>");
}
