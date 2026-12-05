/**
 * Helpers for inspecting D1 errors. D1 wraps driver errors, so the constraint
 * name usually lives on a nested `cause` rather than on the thrown error.
 */

/** Collect messages from an error and its nested causes (D1 wraps errors). */
export function errorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") messages.push(record.message);
      current = record.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join(" | ");
}

/**
 * True when the error (or a nested cause) is a D1 UNIQUE violation for
 * `target` — a table (`"setup_state"`) or `table.column` (`"users.email"`).
 * The target is matched literally, not as a regular expression.
 */
export function isUniqueViolation(error: unknown, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`UNIQUE constraint failed:\\s*${escaped}`, "i").test(
    errorMessages(error),
  );
}
