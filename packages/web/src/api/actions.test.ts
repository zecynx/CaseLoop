import { afterEach, describe, expect, it, vi } from "vitest";
import { apiAction } from "./actions";
import { ApiError } from "./client";

const originalFetch = global.fetch;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("apiAction", () => {
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("posts to /api/actions/<name> and returns output", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, { rows: [{ id: "c1" }] }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const output = await apiAction<{ rows: unknown[] }>("case.list", {
      status: "new",
    });

    expect(output).toEqual({ rows: [{ id: "c1" }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/actions/case.list");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ status: "new" }));
    expect(new Headers(init.headers).get("Content-Type")).toBe(
      "application/json",
    );
  });

  it("maps worker envelope to ApiError", async () => {
    global.fetch = vi.fn(async () =>
      jsonResponse(409, { error: "invalid_transition" }),
    ) as unknown as typeof fetch;

    const error = await apiAction("case.transition", {
      id: "c1",
      to: "closed",
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: "invalid_transition" });
  });
});
