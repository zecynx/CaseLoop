import { api } from "./client";

/**
 * Invoke a worker action through the M1 action bridge. Inputs are sent as a
 * JSON body; the worker's error envelope is surfaced as ApiError by `api`.
 */
export async function apiAction<T>(
  name: string,
  input: unknown = {},
): Promise<T> {
  return api<T>(`/api/actions/${name}`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}
