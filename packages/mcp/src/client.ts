import type { McpConfig } from "./config.js";

/**
 * A worker envelope error (`status` > 0) or a transport failure (`status` 0).
 * `code` mirrors the worker's `error` field, or `timeout` / `request_failed`.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    detail?: string,
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "ApiError";
  }
}

export interface RequestOptions {
  body?: unknown;
}

type FetchFn = typeof fetch;

export class ApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;

  constructor(config: McpConfig, fetchFn: FetchFn = fetch) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.token = config.token;
    this.timeoutMs = config.timeoutMs;
    this.fetchFn = fetchFn;
  }

  /** Keep credentials out of thrown messages even for transport errors. */
  private redact(text: string): string {
    if (this.token === "") return text;
    return text
      .split(this.token)
      .join("[redacted]")
      .split(encodeURIComponent(this.token))
      .join("[redacted]");
  }

  async request(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          ...(opts.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new ApiError(response.status, await this.errorCode(response));
      }
      if (response.status === 204) return undefined;

      const text = await response.text();
      if (text === "") return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(response.status, "invalid_json");
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw new ApiError(0, "timeout");
      }
      const detail =
        error instanceof Error ? this.redact(error.message) : undefined;
      throw new ApiError(0, "request_failed", detail);
    } finally {
      clearTimeout(timer);
    }
  }

  private async errorCode(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error !== "") {
        return body.error;
      }
    } catch {
      // Non-JSON error bodies fall back to the generic code.
    }
    return "request_failed";
  }
}
