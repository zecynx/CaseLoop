import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./client";

const originalFetch = global.fetch;

function mockResponse(status: number, body?: unknown) {
  global.fetch = vi.fn(
    async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers:
          body === undefined ? undefined : { "Content-Type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

describe("api client", () => {
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("non-2xx throws ApiError with envelope code", async () => {
    mockResponse(401, { error: "unauthorized" });

    await expect(api("/api/auth/me")).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });

  it("non-2xx without a JSON envelope still throws ApiError", async () => {
    global.fetch = vi.fn(
      async () => new Response("bad gateway", { status: 502 }),
    ) as unknown as typeof fetch;

    const error = await api("/api/auth/me").catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502 });
  });

  it("204 resolves to undefined", async () => {
    mockResponse(204);

    await expect(api("/api/auth/logout", { method: "POST" })).resolves.toBe(
      undefined,
    );
  });

  it("parses the JSON body on success", async () => {
    mockResponse(200, { user: { id: "u1", email: "a@b.c", name: "A" } });

    await expect(api("/api/auth/me")).resolves.toEqual({
      user: { id: "u1", email: "a@b.c", name: "A" },
    });
  });
});
