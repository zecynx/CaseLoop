import { describe, expect, it, vi } from "vitest";
import { ApiError, buildUrl, createClient } from "../src/index.js";

describe("transport", () => {
  it("builds /v1 URLs by default and /api when configured", () => {
    expect(
      buildUrl("https://cl.example.com/", "/v1", "/actions/case.list"),
    ).toBe("https://cl.example.com/v1/actions/case.list");
    expect(
      buildUrl("https://cl.example.com", "/api", "/actions/case.list"),
    ).toBe("https://cl.example.com/api/actions/case.list");
  });

  it("posts the action and bearer token", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = createClient({
      baseUrl: "https://cl.example.com",
      token: "cl_test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.request("case.list", { status: "new" });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://cl.example.com/v1/actions/case.list");
    expect(init.headers).toMatchObject({ authorization: "Bearer cl_test" });
    expect(init.body).toBe(JSON.stringify({ status: "new" }));
  });

  it("maps error envelopes and never leaks the token", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: "forbidden", issues: [{ path: ["x"] }] }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    );
    const client = createClient({
      baseUrl: "https://cl.example.com",
      token: "cl_secret",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const error = await client
      .request("case.create", {})
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });
    expect(JSON.stringify(error)).not.toContain("cl_secret");
  });

  it("maps non-JSON errors to http_<status>", async () => {
    const fetchMock = vi.fn(
      async () => new Response("bad gateway", { status: 502 }),
    );
    const client = createClient({
      baseUrl: "https://cl.example.com",
      token: "cl_test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const error = await client
      .request("case.list", {})
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 502, code: "http_502" });
  });
});
