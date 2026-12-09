import type {
  ActionMeta,
  CaseLoopClient,
  ClientOptions,
  RequestOptions,
} from "./types.js";

const DEFAULT_API_PREFIX = "/v1";
const DEFAULT_TIMEOUT_MS = 10_000;

/** Error from the CaseLoop action API or its transport. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly issues?: unknown,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function normalizeApiPrefix(apiPrefix: string): string {
  const trimmed = apiPrefix.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `/${trimmed}`;
}

export function buildUrl(
  baseUrl: string,
  apiPrefix: string,
  path: string,
): string {
  if (!path.startsWith("/")) {
    throw new Error(`Request path must start with "/": ${path}`);
  }
  return `${normalizeBaseUrl(baseUrl)}${normalizeApiPrefix(apiPrefix)}${path}`;
}

function redactToken(error: unknown, token: string): unknown {
  if (token === "") return error;
  const redact = (text: string): string =>
    text.split(token).join("<redacted>");
  if (error instanceof Error) {
    try {
      error.message = redact(error.message);
      return error;
    } catch {
      const redacted = new Error(redact(error.message));
      redacted.name = error.name;
      redacted.stack = error.stack?.split(token).join("<redacted>");
      return redacted;
    }
  }
  if (typeof error === "string") return redact(error);
  return error;
}

async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    if (
      body !== null &&
      typeof body === "object" &&
      "error" in body &&
      typeof (body as { error: unknown }).error === "string"
    ) {
      const { error, issues } = body as { error: string; issues?: unknown };
      return new ApiError(response.status, error, issues);
    }
  } catch {
    // Non-JSON error bodies fall back to the HTTP status code below.
  }
  return new ApiError(response.status, `http_${response.status}`);
}

export function createClient(options: ClientOptions): CaseLoopClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const apiPrefix = options.apiPrefix ?? DEFAULT_API_PREFIX;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetch ?? fetch;

  async function send(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      accept: "application/json",
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? timeoutMs),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetchFn(buildUrl(baseUrl, apiPrefix, path), init);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        throw new ApiError(0, "timeout");
      }
      throw redactToken(error, options.token);
    }

    if (!response.ok) {
      throw await toApiError(response);
    }
    return response;
  }

  async function request<T = unknown>(
    action: string,
    input: unknown = {},
    opts?: RequestOptions,
  ): Promise<T> {
    const response = await send(
      "POST",
      `/actions/${encodeURIComponent(action)}`,
      input ?? {},
      opts,
    );
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (text === "") return undefined as T;
    return JSON.parse(text) as T;
  }

  async function meta(): Promise<ActionMeta[]> {
    const response = await send("GET", "/actions/meta");
    const body = (await response.json()) as { actions?: unknown };
    if (!Array.isArray(body.actions)) {
      throw new ApiError(0, "invalid_response");
    }
    return body.actions as ActionMeta[];
  }

  return {
    request,
    meta,
    case: {
      list: (input = {}) => request("case.list", input),
      get: (input) => request("case.get", input),
      create: (input) => request("case.create", input),
      transition: (input) => request("case.transition", input),
      summary: () => request("case.summary", {}),
      statsByVariant: (input = {}) => request("case.statsByVariant", input),
      export: (input = {}) => request("case.export", input),
    },
    patrolTask: {
      run: (input) => request("patrolTask.run", input),
    },
    patrolRun: {
      list: (input = {}) => request("patrolRun.list", input),
    },
    regression: {
      run: (input) => request("regression.run", input),
      list: (input) => request("regression.list", input),
    },
  };
}
