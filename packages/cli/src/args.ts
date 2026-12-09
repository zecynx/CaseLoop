import { parseArgs } from "node:util";
import type { ConfigFlags } from "./config.js";

/** Malformed command lines exit with code 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

export interface CommandOptions {
  query?: string;
  title?: string;
  description?: string;
  severity?: string;
  source?: string;
  status?: string;
  cursor?: string;
  to?: string;
  format?: string;
  output?: string;
  limit?: string;
}

export interface CliArgs {
  positionals: string[];
  flags: ConfigFlags & { config?: string };
  options: CommandOptions;
  json: boolean;
  help: boolean;
  version: boolean;
}

const OPTIONS = {
  "base-url": { type: "string" },
  token: { type: "string" },
  "api-prefix": { type: "string" },
  timeout: { type: "string" },
  config: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  query: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  severity: { type: "string" },
  source: { type: "string" },
  status: { type: "string" },
  cursor: { type: "string" },
  to: { type: "string" },
  format: { type: "string" },
  output: { type: "string", short: "o" },
  limit: { type: "string" },
} as const;

export function parseCliArgs(argv: string[]): CliArgs {
  try {
    const parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    const values = parsed.values;

    return {
      positionals: parsed.positionals,
      flags: {
        baseUrl: values["base-url"],
        token: values.token,
        apiPrefix: values["api-prefix"],
        timeout: values.timeout,
        config: values.config,
      },
      options: {
        query: values.query,
        title: values.title,
        description: values.description,
        severity: values.severity,
        source: values.source,
        status: values.status,
        cursor: values.cursor,
        to: values.to,
        format: values.format,
        output: values.output,
        limit: values.limit,
      },
      json: values.json ?? false,
      help: values.help ?? false,
      version: values.version ?? false,
    };
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}
