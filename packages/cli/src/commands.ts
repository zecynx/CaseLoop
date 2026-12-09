import { writeFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  ApiError,
  createClient,
  type CaseExportOutput,
} from "@caseloop/api-client";
import {
  parseCliArgs,
  UsageError,
  type CliArgs,
  type CommandOptions,
} from "./args.js";
import {
  ConfigError,
  configPath,
  readConfigFile,
  redactToken,
  resolveConfig,
  writeConfigFile,
  type ResolvedConfig,
  type StoredConfig,
} from "./config.js";

const VERSION = "0.1.0";

const USAGE = `Usage: cl [global options] <command> [command options]

Commands:
  config path
  config show
  config set --base-url <url> [--token <token>] [--api-prefix <prefix>] [--timeout <ms>]
  case list [--status <status>] [--source <source>] [--severity <severity>] [--cursor <cursor>]
  case get <id>
  case create --query <query> [--title <title>] [--description <text>] [--severity <level>] [--source <source>]
  case transition <id> --to <status>
  patrol run <taskId>
  regression run <caseId>
  regression list <caseId>
  export cases [--format csv] [-o <file>] [--status <status>] [--source <source>] [--severity <severity>] [--limit <n>]

Global options:
  --base-url <url>       API base URL (defaults to CASELOOP_BASE_URL or config file)
  --token <token>        API token (defaults to CASELOOP_API_TOKEN or config file)
  --api-prefix <prefix>  API prefix (defaults to /v1)
  --timeout <ms>         Request timeout in milliseconds (defaults to 10000)
  --config <path>        Config file path (defaults to ~/.config/caseloop/config.json)
  --json                 Print JSON output
  -h, --help             Show this help
  -v, --version          Show the version
`;

/** The part of @caseloop/api-client the CLI relies on (easy to stub in tests). */
export interface RequestClient {
  request<T = unknown>(
    action: string,
    input?: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<T>;
}

export interface RunDeps {
  client?: RequestClient;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  /** Used to redact secrets when the client is injected by a caller. */
  token?: string;
}

interface Runtime {
  path: string;
  file: StoredConfig;
  config: ResolvedConfig;
}

function loadRuntime(args: CliArgs, deps: RunDeps): Runtime {
  const env = deps.env ?? process.env;
  const home = deps.homedir ?? osHomedir();
  const path = args.flags.config ?? configPath(env, home);
  const file = readConfigFile(path);
  const config = resolveConfig({ flags: args.flags, env, file });
  return { path, file, config };
}

function clientFor(deps: RunDeps, runtime: Runtime): RequestClient {
  if (deps.client !== undefined) return deps.client;

  const { baseUrl, token, apiPrefix, timeoutMs } = runtime.config;
  if (baseUrl === "") {
    throw new UsageError(
      "base URL is required: pass --base-url, set CASELOOP_BASE_URL, or run `cl config set --base-url <url>`.",
    );
  }
  if (token === "") {
    throw new UsageError(
      "API token is required: pass --token, set CASELOOP_API_TOKEN, or run `cl config set --token <token>`.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new UsageError(
      "base URL must be a valid http(s) URL, for example https://cases.example.com.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError(
      "base URL must be a valid http(s) URL, for example https://cases.example.com.",
    );
  }

  return createClient({ baseUrl, token, apiPrefix, timeoutMs });
}

function apiClient(args: CliArgs, deps: RunDeps): RequestClient {
  return clientFor(deps, loadRuntime(args, deps));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatCase(value: unknown): string {
  if (!isRecord(value)) return JSON.stringify(value);
  const parts = [
    value.id,
    value.status,
    value.severity,
    value.query ?? value.title,
  ].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.length > 0 ? parts.join("  ") : JSON.stringify(value);
}

function formatCaseList(value: unknown): string {
  const rows =
    isRecord(value) && Array.isArray(value.rows) ? value.rows : [];
  if (rows.length === 0) return "No cases.";
  return rows.map(formatCase).join("\n");
}

function formatList(value: unknown): string {
  const rows = Array.isArray(value) ? value : [];
  if (rows.length === 0) return "No rows.";
  return rows.map((row) => JSON.stringify(row)).join("\n");
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

function printResult(
  args: CliArgs,
  deps: RunDeps,
  value: unknown,
  human: (value: unknown) => string,
): number {
  if (args.json) {
    deps.stdout(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    deps.stdout(`${human(value)}\n`);
  }
  return 0;
}

function required(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === "") {
    throw new UsageError(`${label} is required.`);
  }
  return value;
}

function pickInput(
  options: CommandOptions,
  keys: Array<keyof CommandOptions>,
): Record<string, string> {
  const input: Record<string, string> = {};
  for (const key of keys) {
    const value = options[key];
    if (value !== undefined) input[key] = value;
  }
  return input;
}

async function configCommand(
  args: CliArgs,
  deps: RunDeps,
  sub: string | undefined,
): Promise<number> {
  const env = deps.env ?? process.env;
  const home = deps.homedir ?? osHomedir();
  const path = args.flags.config ?? configPath(env, home);

  switch (sub) {
    case "path":
      deps.stdout(`${path}\n`);
      return 0;

    case "show": {
      const file = readConfigFile(path);
      const config = resolveConfig({ flags: args.flags, env, file });
      const shown = {
        baseUrl: config.baseUrl,
        token: config.token === "" ? "" : "<redacted>",
        apiPrefix: config.apiPrefix,
        timeoutMs: config.timeoutMs,
        configPath: path,
      };
      if (args.json) {
        deps.stdout(`${JSON.stringify(shown, null, 2)}\n`);
      } else {
        deps.stdout(`baseUrl: ${config.baseUrl === "" ? "(unset)" : config.baseUrl}\n`);
        deps.stdout(`token: ${config.token === "" ? "(unset)" : "<redacted>"}\n`);
        deps.stdout(`apiPrefix: ${config.apiPrefix}\n`);
        deps.stdout(`timeoutMs: ${config.timeoutMs}\n`);
        deps.stdout(`configPath: ${path}\n`);
      }
      return 0;
    }

    case "set": {
      const next: StoredConfig = { ...readConfigFile(path) };
      let changed = false;

      if (args.flags.baseUrl !== undefined) {
        next.baseUrl = args.flags.baseUrl.trim();
        changed = true;
      }
      if (args.flags.token !== undefined) {
        next.token = args.flags.token.trim();
        changed = true;
      }
      if (args.flags.apiPrefix !== undefined) {
        next.apiPrefix = resolveConfig({
          flags: { apiPrefix: args.flags.apiPrefix },
        }).apiPrefix;
        changed = true;
      }
      if (args.flags.timeout !== undefined) {
        next.timeoutMs = resolveConfig({
          flags: { timeout: args.flags.timeout },
        }).timeoutMs;
        changed = true;
      }

      if (!changed) {
        throw new UsageError(
          "config set requires at least one of --base-url, --token, --api-prefix, or --timeout.",
        );
      }

      writeConfigFile(path, next);
      if (args.json) {
        deps.stdout(`${JSON.stringify({ path }, null, 2)}\n`);
      } else {
        deps.stdout(`${path}\n`);
      }
      return 0;
    }

    default:
      throw new UsageError(`unknown config command: ${sub ?? "(none)"}`);
  }
}

async function caseCommand(
  args: CliArgs,
  deps: RunDeps,
  sub: string | undefined,
  rest: string[],
): Promise<number> {
  switch (sub) {
    case "list": {
      const input = pickInput(args.options, [
        "status",
        "source",
        "severity",
        "cursor",
      ]);
      const client = apiClient(args, deps);
      const result = await client.request("case.list", input);
      return printResult(args, deps, result, formatCaseList);
    }

    case "get": {
      const id = required(rest[0], "case id");
      const client = apiClient(args, deps);
      const result = await client.request("case.get", { id });
      return printResult(args, deps, result, formatCase);
    }

    case "create": {
      const query = required(args.options.query, "--query");
      const input: Record<string, unknown> = { query };
      for (const key of [
        "title",
        "description",
        "severity",
        "source",
      ] as const) {
        const value = args.options[key];
        if (value !== undefined) input[key] = value;
      }
      const client = apiClient(args, deps);
      const result = await client.request("case.create", input);
      return printResult(args, deps, result, formatCase);
    }

    case "transition": {
      const id = required(rest[0], "case id");
      const to = required(args.options.to, "--to");
      const client = apiClient(args, deps);
      const result = await client.request("case.transition", { id, to });
      return printResult(args, deps, result, formatCase);
    }

    default:
      throw new UsageError(`unknown case command: ${sub ?? "(none)"}`);
  }
}

async function patrolCommand(
  args: CliArgs,
  deps: RunDeps,
  sub: string | undefined,
  rest: string[],
): Promise<number> {
  if (sub !== "run") {
    throw new UsageError(`unknown patrol command: ${sub ?? "(none)"}`);
  }
  const id = required(rest[0], "task id");
  const client = apiClient(args, deps);
  const result = await client.request("patrolTask.run", { id });
  return printResult(args, deps, result, formatValue);
}

async function regressionCommand(
  args: CliArgs,
  deps: RunDeps,
  sub: string | undefined,
  rest: string[],
): Promise<number> {
  const caseId = required(rest[0], "case id");
  const client = apiClient(args, deps);

  switch (sub) {
    case "run": {
      const result = await client.request("regression.run", { caseId });
      return printResult(args, deps, result, formatValue);
    }
    case "list": {
      const result = await client.request("regression.list", { caseId });
      return printResult(args, deps, result, formatList);
    }
    default:
      throw new UsageError(`unknown regression command: ${sub ?? "(none)"}`);
  }
}

async function exportCommand(
  args: CliArgs,
  deps: RunDeps,
  sub: string | undefined,
): Promise<number> {
  if (sub !== "cases") {
    throw new UsageError(`unknown export command: ${sub ?? "(none)"}`);
  }

  const format = args.options.format ?? "csv";
  if (format !== "csv") {
    throw new UsageError(
      `unsupported export format: ${format} (only "csv" is supported).`,
    );
  }

  const input: Record<string, unknown> = pickInput(args.options, [
    "status",
    "source",
    "severity",
  ]);
  if (args.options.limit !== undefined) {
    const maxRows = Number(args.options.limit);
    if (!Number.isInteger(maxRows) || maxRows <= 0) {
      throw new UsageError("--limit must be a positive integer.");
    }
    input.maxRows = maxRows;
  }

  const client = apiClient(args, deps);
  const result = await client.request<CaseExportOutput>("case.export", input);

  if (args.options.output !== undefined) {
    const target = isAbsolute(args.options.output)
      ? args.options.output
      : join(deps.cwd, args.options.output);
    writeFileSync(target, result.content);
    if (args.json) {
      deps.stdout(
        `${JSON.stringify(
          {
            path: target,
            rowCount: result.rowCount,
            truncated: result.truncated,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      deps.stdout(`Wrote ${result.rowCount} row(s) to ${target}\n`);
    }
    return 0;
  }

  if (args.json) {
    deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    deps.stdout(result.content);
  }
  return 0;
}

async function dispatch(args: CliArgs, deps: RunDeps): Promise<number> {
  const [command, sub, ...rest] = args.positionals;

  switch (command) {
    case undefined:
      throw new UsageError(`missing command\n\n${USAGE}`);
    case "config":
      return configCommand(args, deps, sub);
    case "case":
      return caseCommand(args, deps, sub, rest);
    case "patrol":
      return patrolCommand(args, deps, sub, rest);
    case "regression":
      return regressionCommand(args, deps, sub, rest);
    case "export":
      return exportCommand(args, deps, sub);
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

function tokenFor(args: CliArgs, deps: RunDeps): string {
  if (deps.token !== undefined) return deps.token;
  try {
    const env = deps.env ?? process.env;
    const home = deps.homedir ?? osHomedir();
    const path = args.flags.config ?? configPath(env, home);
    return resolveConfig({
      flags: args.flags,
      env,
      file: readConfigFile(path),
    }).token;
  } catch {
    return args.flags.token ?? "";
  }
}

function report(error: unknown, deps: RunDeps, token: string): number {
  let message: string;
  if (error instanceof ApiError) {
    message =
      error.status > 0 ? `${error.code} (status ${error.status})` : error.code;
    if (error.issues !== undefined) {
      try {
        message += ` ${JSON.stringify(error.issues)}`;
      } catch {
        // Ignore non-serializable issues; the code still explains the failure.
      }
    }
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }

  deps.stderr(`error: ${redactToken(message, token)}\n`);
  return error instanceof UsageError || error instanceof ConfigError ? 2 : 1;
}

export async function run(argv: string[], deps: RunDeps): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    return report(error, deps, deps.token ?? "");
  }

  if (args.help) {
    deps.stdout(USAGE);
    return 0;
  }
  if (args.version) {
    deps.stdout(`${VERSION}\n`);
    return 0;
  }

  try {
    return await dispatch(args, deps);
  } catch (error) {
    return report(error, deps, tokenFor(args, deps));
  }
}
