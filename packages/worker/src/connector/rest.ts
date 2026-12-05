// Generic REST search connector (M2 Task 5).
//
// Turns any search HTTP endpoint that follows the template conventions into
// NormalizedItem[]. Three layers:
//   1. renderTemplate / renderPathTemplate — `{{var}}` substitution for
//      request templates (raw values / URL-path-encoded values).
//   2. resolvePath    — minimal JSONPath subset for response mapping.
//   3. fetchSearch    — URL/header/body assembly, 10s-timeout fetch, response
//      mapping (first-occurrence dedupe, rank = deduped index + 1, then
//      truncation to `size` unique items), and the raw response text for
//      snapshot storage.
//
// Workers-only: uses fetch, AbortController, URLSearchParams — no Node APIs.

import { z } from "zod";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ConnectorErrorCode =
  | "invalid_config" // requestTpl/responseMap fail zod validation
  | "fetch_failed" // network error or timeout (including body read)
  | "http_error" // non-2xx response (carries `status`)
  | "invalid_json" // response body is not JSON
  | "mapping_error"; // items path missing / not an array / malformed path

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly status?: number;

  constructor(code: ConnectorErrorCode, message: string, status?: number) {
    super(message);
    this.name = "ConnectorError";
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Zod schemas — exported for reuse by the connector CRUD actions.
// ---------------------------------------------------------------------------

// Mapping paths must use the JSONPath subset below and therefore start with
// `$`. Enforcing it here catches config mistakes at CRUD time instead of at
// fetch time. The refine reuses parsePath (function declaration, hoisted) so
// syntactically malformed paths are rejected at validation time too.
const jsonPathSchema = z
  .string()
  .min(1)
  .regex(/^\$/, "path must start with '$'")
  .refine(
    (path) => {
      try {
        parsePath(path);
        return true;
      } catch {
        return false;
      }
    },
    { message: "malformed mapping path" },
  );

export const requestTplSchema = z.object({
  method: z.enum(["GET", "POST"]),
  // URL path appended to the endpoint; may contain {{query}} — variable
  // values are encodeURIComponent'd at render time (renderPathTemplate), so a
  // `?`/`#`/` ` in the query cannot break out of the path segment.
  path: z.string().default(""),
  // Header values may contain {{query}}.
  headers: z.record(z.string(), z.string()).default({}),
  // Values may contain {{query}} / {{size}} / {{offset}}; URL-encoded at
  // assembly time via URLSearchParams.
  queryParams: z.record(z.string(), z.string()).default({}),
  // Body template (POST only; ignored for GET). May contain the same vars.
  // For JSON bodies use {{query_json}} — raw {{query}} containing `"` or `\`
  // produces invalid JSON.
  body: z.string().nullable().default(null),
});

export const responseMapSchema = z.object({
  // Path resolving to the result array.
  items: jsonPathSchema,
  fields: z.object({
    item_id: jsonPathSchema,
    title: jsonPathSchema.optional(),
    category: jsonPathSchema.optional(),
    imageUrl: jsonPathSchema.optional(),
    price: jsonPathSchema.optional(),
    // attr name → path; values are carried through untyped (unknown).
    attrs: z.record(z.string(), jsonPathSchema).optional(),
  }),
});

export type RequestTpl = z.infer<typeof requestTplSchema>;
export type ResponseMap = z.infer<typeof responseMapSchema>;

export interface NormalizedItem {
  item_id: string;
  title: string | null;
  category: string | null;
  imageUrl: string | null;
  price: string | null;
  attrs: Record<string, unknown> | null;
  rank: number;
}

// ---------------------------------------------------------------------------
// renderTemplate
// ---------------------------------------------------------------------------

const PLACEHOLDER_RE = /\{\{([^{}]+)\}\}/g;

function render(
  tpl: string,
  vars: Record<string, string>,
  encode: (value: string) => string,
): string {
  return tpl.replace(PLACEHOLDER_RE, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name)
      ? encode(vars[name])
      : match,
  );
}

/**
 * Replaces `{{name}}` placeholders with vars[name]. Exact match — the name is
 * NOT trimmed (`{{ q }}` looks up a variable literally named " q "), and
 * values are substituted raw (no encoding). Unknown placeholders are left
 * untouched so templates may contain other literal `{{...}}` text.
 */
export function renderTemplate(
  tpl: string,
  vars: Record<string, string>,
): string {
  return render(tpl, vars, (value) => value);
}

/**
 * renderTemplate for URL paths: variable values are encodeURIComponent'd so
 * reserved characters (`?`, `#`, `&`, space, ...) in the query text stay
 * inside the path segment and cannot open a fake query string or fragment.
 * Literal template text is left as-is (template authors keep full control of
 * the static path shape).
 */
export function renderPathTemplate(
  tpl: string,
  vars: Record<string, string>,
): string {
  return render(tpl, vars, encodeURIComponent);
}

// ---------------------------------------------------------------------------
// resolvePath — minimal JSONPath subset
// ---------------------------------------------------------------------------

type Segment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

function parsePath(path: string): Segment[] {
  if (!path.startsWith("$")) {
    throw new Error(`Invalid path "${path}": must start with '$'`);
  }
  const segments: Segment[] = [];
  let i = 1;
  while (i < path.length) {
    if (path[i] === ".") {
      i++;
      const start = i;
      while (i < path.length && path[i] !== "." && path[i] !== "[") i++;
      if (i === start) {
        throw new Error(`Invalid path "${path}": empty key at offset ${start}`);
      }
      segments.push({ kind: "key", key: path.slice(start, i) });
    } else if (path.startsWith("[*]", i)) {
      segments.push({ kind: "wildcard" });
      i += 3;
    } else if (
      path[i] === "[" &&
      (path[i + 1] === "'" || path[i + 1] === '"')
    ) {
      const quote = path[i + 1];
      const end = path.indexOf(`${quote}]`, i + 2);
      if (end === -1) {
        throw new Error(`Invalid path "${path}": unterminated quoted key`);
      }
      segments.push({ kind: "key", key: path.slice(i + 2, end) });
      i = end + 2;
    } else if (path[i] === "[") {
      const end = path.indexOf("]", i);
      const raw = end === -1 ? "" : path.slice(i + 1, end);
      if (end === -1 || !/^\d+$/.test(raw)) {
        throw new Error(
          `Invalid path "${path}": expected [number], [*] or ['key'] at offset ${i}`,
        );
      }
      segments.push({ kind: "index", index: Number(raw) });
      i = end + 1;
    } else {
      throw new Error(
        `Invalid path "${path}": unexpected '${path[i]}' at offset ${i}`,
      );
    }
  }
  return segments;
}

function resolveSegments(value: unknown, segments: Segment[]): unknown {
  if (segments.length === 0) return value;
  const [head, ...rest] = segments;
  if (head.kind === "wildcard") {
    if (!Array.isArray(value)) return undefined;
    return value.map((element) => resolveSegments(element, rest));
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return undefined;
  }
  if (head.kind === "index") {
    if (!Array.isArray(value)) return undefined;
    return resolveSegments(value[head.index], rest);
  }
  // Key access on an array is not part of the subset (use [n] or [*]).
  if (Array.isArray(value)) return undefined;
  return resolveSegments((value as Record<string, unknown>)[head.key], rest);
}

/**
 * Minimal JSONPath subset resolver. Supported syntax:
 *   $            document root (required prefix)
 *   .key         object key               — $.a.b.c
 *   [n]          array index              — $.a[0].b
 *   [*]          array expansion: maps the remaining path over each element
 *                and returns the array of results — $.a[*].b; a trailing [*]
 *                returns the array itself
 *   ['key']      quoted key (single or double quotes; no escapes) — $['key']
 * Anything else throws (malformed path). A path that is syntactically valid
 * but does not exist in the data resolves to undefined — never throws.
 */
export function resolvePath(data: unknown, path: string): unknown {
  return resolveSegments(data, parsePath(path));
}

// ---------------------------------------------------------------------------
// Credential scrubbing
// ---------------------------------------------------------------------------

/** application/x-www-form-urlencoded encoding (what URLSearchParams emits):
 *  like encodeURIComponent except space → `+` and a different allowlist. */
function formEncode(value: string): string {
  return new URLSearchParams({ "": value }).toString().slice(1);
}

/**
 * Scrubs credentials out of third-party error messages before they are
 * surfaced (a failing fetch may echo the request URL, which for
 * auth.type='query' contains the secret). Covers every form the secret can
 * take inside a URL: the raw text, encodeURIComponent output (space → %20)
 * and URLSearchParams/form output (space → +) — replacing only the raw form
 * would leak reversibly-encoded credentials.
 */
export function sanitizeErrorMessage(
  message: string,
  secrets: string[],
): string {
  let out = message;
  for (const secret of secrets) {
    if (secret === "") continue;
    const forms = new Set([
      secret,
      encodeURIComponent(secret),
      formEncode(secret),
    ]);
    for (const form of forms) {
      if (form !== "") out = out.split(form).join("[redacted]");
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// fetchSearch
// ---------------------------------------------------------------------------

export interface FetchSearchOpts {
  endpoint: string;
  requestTpl: RequestTpl;
  responseMap: ResponseMap;
  auth: { type: "none" | "header" | "query"; name: string; value: string };
  query: string;
  size: number;
  /** Total budget including reading the response body. Default 10s. */
  timeoutMs?: number;
}

export interface FetchSearchResult {
  items: NormalizedItem[];
  /** Raw response text, for snapshot storage. */
  rawJson: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Scalar coercion policy: strings pass through; numbers and booleans are
 * coerced via String(); objects/arrays and null/undefined map to null —
 * String({}) would produce the useless "[object Object]".
 */
function toScalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function fetchSearch(
  fetchFn: typeof fetch,
  opts: FetchSearchOpts,
): Promise<FetchSearchResult> {
  const tplResult = requestTplSchema.safeParse(opts.requestTpl);
  if (!tplResult.success) {
    throw new ConnectorError(
      "invalid_config",
      `Invalid request template: ${formatZodIssues(tplResult.error)}`,
    );
  }
  const mapResult = responseMapSchema.safeParse(opts.responseMap);
  if (!mapResult.success) {
    throw new ConnectorError(
      "invalid_config",
      `Invalid response mapping: ${formatZodIssues(mapResult.error)}`,
    );
  }
  const tpl = tplResult.data;
  const map = mapResult.data;
  const secrets = opts.auth.value === "" ? [] : [opts.auth.value];

  // Template vars:
  //   {{query}}      raw query text. Safe in queryParams (URLSearchParams
  //                  encodes once at assembly) and headers. In a JSON body it
  //                  can produce invalid JSON (`"`, `\`) — prefer
  //                  {{query_json}} there; raw form kept for back-compat.
  //   {{query_json}} JSON-string-escaped query text WITHOUT the surrounding
  //                  quotes (JSON.stringify minus the outer `"`), for JSON
  //                  body templates: {"q":"{{query_json}}"} is always valid.
  //   {{size}} / {{offset}} — numeric strings (offset is always 0 for now).
  // Path templates are rendered separately via renderPathTemplate, which
  // encodes values — pre-encoding here would double-encode queryParams.
  const vars = {
    query: opts.query,
    query_json: JSON.stringify(opts.query).slice(1, -1),
    size: String(opts.size),
    offset: "0",
  };

  // --- URL assembly ---
  // Encoded path values keep `?`/`#` out of the path, so the `?`-detection
  // below only sees a real query string (endpoint's own or none).
  const base = `${opts.endpoint}${renderPathTemplate(tpl.path, vars)}`;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(tpl.queryParams)) {
    params.append(key, renderTemplate(value, vars));
  }
  if (opts.auth.type === "query") {
    // set (not append): an auth name that collides with a template query param
    // must replace it, so the credential is never sent twice or shadowed by a
    // caller-controlled value.
    params.set(opts.auth.name, opts.auth.value);
  }
  const queryString = params.toString();
  const url = queryString
    ? `${base}${base.includes("?") ? "&" : "?"}${queryString}`
    : base;

  // --- headers / body ---
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(tpl.headers)) {
    headers[key] = renderTemplate(value, vars);
  }
  if (opts.auth.type === "header") {
    headers[opts.auth.name] = opts.auth.value;
  }
  let body: string | undefined;
  if (tpl.method === "POST" && tpl.body !== null) {
    body = renderTemplate(tpl.body, vars);
    const hasContentType = Object.keys(headers).some(
      (key) => key.toLowerCase() === "content-type",
    );
    if (!hasContentType) headers["Content-Type"] = "application/json";
  }

  // --- fetch with timeout (AbortController works in Workers) ---
  // The timer stays armed until the response BODY has been read: clearing
  // it when fetch resolves would only bound time-to-headers and let a
  // stalled body stream hang the request forever.
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: tpl.method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      const reason = controller.signal.aborted
        ? `timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new ConnectorError(
        "fetch_failed",
        sanitizeErrorMessage(`Search request failed: ${reason}`, secrets),
      );
    }

    if (!response.ok) {
      throw new ConnectorError(
        "http_error",
        `Search endpoint returned HTTP ${response.status}`,
        response.status,
      );
    }

    let rawJson: string;
    try {
      rawJson = await response.text();
    } catch (error) {
      // A body-read timeout surfaces as an AbortError from the cancelled
      // stream — report it as a fetch failure, not a JSON problem.
      const reason = isAbortError(error)
        ? `timed out after ${timeoutMs}ms reading the response body`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new ConnectorError(
        "fetch_failed",
        sanitizeErrorMessage(`Search request failed: ${reason}`, secrets),
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(rawJson);
    } catch {
      throw new ConnectorError(
        "invalid_json",
        "Search endpoint returned a non-JSON response",
      );
    }

    // --- response mapping ---
    try {
      const resolved = resolvePath(data, map.items);
      if (!Array.isArray(resolved)) {
        throw new ConnectorError(
          "mapping_error",
          `Items path "${map.items}" did not resolve to an array`,
        );
      }

      const fields = map.fields;
      const items: NormalizedItem[] = [];
      const seen = new Set<string>();
      let skipped = 0;
      for (const entry of resolved) {
        const itemId = toScalar(resolvePath(entry, fields.item_id));
        if (itemId === null || itemId === "") {
          skipped++;
          continue;
        }
        if (seen.has(itemId)) continue; // keep first occurrence
        seen.add(itemId);

        let attrs: Record<string, unknown> | null = null;
        if (fields.attrs) {
          attrs = {};
          for (const [name, path] of Object.entries(fields.attrs)) {
            const value = resolvePath(entry, path);
            attrs[name] = value === undefined ? null : value;
          }
        }

        items.push({
          item_id: itemId,
          title: fields.title ? toScalar(resolvePath(entry, fields.title)) : null,
          category: fields.category
            ? toScalar(resolvePath(entry, fields.category))
            : null,
          imageUrl: fields.imageUrl
            ? toScalar(resolvePath(entry, fields.imageUrl))
            : null,
          price: fields.price
            ? toScalar(resolvePath(entry, fields.price))
            : null,
          attrs,
          rank: items.length + 1, // rank = deduped array index + 1
        });
      }
      if (skipped > 0) {
        console.warn(
          `connector: skipped ${skipped} item(s) with missing/empty item_id`,
        );
      }
      // Dedupe across the full result first, then slice: a page of `size`
      // unique items must not shrink just because the provider repeated ids
      // inside the first `size` entries.
      return { items: items.slice(0, opts.size), rawJson };
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      // Malformed mapping paths throw from resolvePath — report as mapping_error.
      const reason = error instanceof Error ? error.message : String(error);
      throw new ConnectorError("mapping_error", reason);
    }
  } finally {
    clearTimeout(timer);
  }
}
