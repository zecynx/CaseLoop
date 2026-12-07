/**
 * API token scope matching (M3). A token's scopes are a list of action-name
 * patterns; a missing (NULL) scopes column means the legacy full-access token.
 *
 * Matching rules:
 *   "*"        — allows every action
 *   "case.*"   — namespace prefix: every action named "case.<anything>"
 *   "case.list"— exact action name
 *
 * Namespaces may mix case ("patrolTask.*") so camelCase action families such as
 * patrolQuery/patrolTask/llmProvider remain grantable.
 */
export const SCOPE_PATTERN = /^(\*|[a-zA-Z]+\.\*|[a-zA-Z]+\.[a-zA-Z]+)$/;

export function scopeAllows(scopes: string[], action: string): boolean {
  return scopes.some((scope) => {
    if (scope === "*") return true;
    if (scope.endsWith(".*")) return action.startsWith(scope.slice(0, -1));
    return scope === action;
  });
}

/** Parse the stored JSON array; NULL is the legacy "all actions" grant. */
export function parseScopes(raw: string | null): string[] {
  if (raw === null) return ["*"];
  try {
    const value: unknown = JSON.parse(raw);
    if (
      Array.isArray(value) &&
      value.every((scope) => typeof scope === "string")
    ) {
      return value;
    }
  } catch {
    // Corrupt data must fail closed rather than widen access.
  }
  return [];
}

/** Absent or exactly ["*"] is stored as NULL (legacy semantics). */
export function serializeScopes(scopes: string[] | undefined): string | null {
  if (scopes === undefined) return null;
  if (scopes.length === 1 && scopes[0] === "*") return null;
  return JSON.stringify(scopes);
}
