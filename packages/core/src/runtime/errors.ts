import { DrizzleQueryError } from "drizzle-orm/errors";

/**
 * Drizzle bundles its error class per entry point, so a duplicated copy can
 * fail `instanceof` across module instances. Fall back to the constructor name.
 */
function isDrizzleQueryError(
  err: unknown,
): err is Error & { query?: unknown; cause?: unknown } {
  if (err instanceof DrizzleQueryError) return true;
  if (!(err instanceof Error)) return false;
  const constructorName = (err.constructor as { name?: string } | undefined)
    ?.name;
  return (
    constructorName === "DrizzleQueryError" || err.name === "DrizzleQueryError"
  );
}

/**
 * Strip DrizzleQueryError bound parameters before logging. The raw error's
 * message embeds `params: [...]`, which can contain API token hashes.
 */
export function sanitizeError(err: unknown): unknown {
  if (!isDrizzleQueryError(err)) return err;

  const query = typeof err.query === "string" ? err.query : null;
  const sanitized: Record<string, unknown> = {
    name: "DrizzleQueryError",
    message:
      query === null
        ? "Failed query (parameters redacted)"
        : `Failed query: ${query}\nparams: [redacted]`,
    query,
  };

  if (err.cause !== undefined && err.cause !== err) {
    sanitized.cause = sanitizeError(err.cause);
  }
  return sanitized;
}
