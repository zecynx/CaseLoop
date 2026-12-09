/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it, vi } from "vitest";
import { CONNECTOR_PRESETS } from "@caseloop/core/connector/presets";
import {
  ConnectorError,
  fetchSearch,
  renderPathTemplate,
  renderTemplate,
  requestTplSchema,
  resolvePath,
  responseMapSchema,
  sanitizeErrorMessage,
  type FetchSearchOpts,
  type RequestTpl,
  type ResponseMap,
} from "@caseloop/core/connector/rest";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): { fetchFn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const initOrEmpty = init ?? {};
    calls.push({ url, init: initOrEmpty });
    return impl(url, initOrEmpty);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function baseOpts(overrides: Partial<FetchSearchOpts> = {}): FetchSearchOpts {
  return {
    endpoint: "https://search.example.com",
    auth: { type: "none", name: "", value: "" },
    requestTpl: {
      method: "GET",
      path: "/search",
      headers: {},
      queryParams: { q: "{{query}}" },
      body: null,
    },
    responseMap: {
      items: "$.items",
      fields: { item_id: "$.id", title: "$.title" },
    },
    query: "phone",
    size: 20,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// renderTemplate / renderPathTemplate
// ---------------------------------------------------------------------------

describe("renderTemplate", () => {
  it("replaces every known placeholder with the raw value", () => {
    expect(
      renderTemplate("/q/{{query}}/n/{{size}}/o/{{offset}}", {
        query: " a?b#c d ",
        size: "20",
        offset: "0",
      }),
    ).toBe("/q/ a?b#c d /n/20/o/0");
  });

  it("leaves unknown placeholders untouched and does not trim names", () => {
    expect(renderTemplate("{{query}}/{{unknown}}/{{ q }}", { query: "x" })).toBe(
      "x/{{unknown}}/{{ q }}",
    );
  });
});

describe("renderPathTemplate", () => {
  it("URL-encodes variable values so ? / # cannot break out of the path", () => {
    expect(
      renderPathTemplate("/idx/{{query}}/_search", { query: "a?b#c d" }),
    ).toBe("/idx/a%3Fb%23c%20d/_search");
  });

  it("leaves literal template text and unknown placeholders as-is", () => {
    expect(renderPathTemplate("/{{query}}/{{unknown}}", { query: "x y" })).toBe(
      "/x%20y/{{unknown}}",
    );
  });
});

// ---------------------------------------------------------------------------
// sanitizeErrorMessage
// ---------------------------------------------------------------------------

describe("sanitizeErrorMessage", () => {
  it("redacts raw, encodeURIComponent and form-encoded forms of every secret", () => {
    const secret = "key with space&100%中文";
    const formEncoded = new URLSearchParams({ "": secret }).toString().slice(1);
    const other = "another-secret";
    const message = [
      `raw=${secret}`,
      `url=${encodeURIComponent(secret)}`,
      `form=${formEncoded}`,
      `other=${other}`,
    ].join(" | ");

    const sanitized = sanitizeErrorMessage(message, [secret, other]);

    expect(sanitized).not.toContain(secret);
    expect(sanitized).not.toContain(encodeURIComponent(secret));
    expect(sanitized).not.toContain(formEncoded);
    expect(sanitized).not.toContain(other);
    expect(sanitized.match(/\[redacted\]/g)).toHaveLength(4);
  });

  it("ignores empty secrets and leaves unrelated text alone", () => {
    expect(sanitizeErrorMessage("nothing secret here", ["", "x"])).toBe(
      "nothing secret here",
    );
  });
});

// ---------------------------------------------------------------------------
// resolvePath
// ---------------------------------------------------------------------------

describe("resolvePath", () => {
  const data = {
    a: { b: [{ c: 1 }, { c: 2 }], "weird key": { d: "x" } },
    list: [10, 20],
  };

  it("resolves root, dotted keys, indexes and quoted keys", () => {
    expect(resolvePath(data, "$")).toBe(data);
    expect(resolvePath({ a: { b: { c: 42 } } }, "$.a.b.c")).toBe(42);
    expect(resolvePath(data, "$.a.b[0].c")).toBe(1);
    expect(resolvePath(data, "$.list[1]")).toBe(20);
    expect(resolvePath(data, "$['a']['weird key'].d")).toBe("x");
    expect(resolvePath(data, '$["list"][0]')).toBe(10);
  });

  it("expands [*] over arrays, mapping the remaining path per element", () => {
    expect(resolvePath(data, "$.a.b[*].c")).toEqual([1, 2]);
    expect(resolvePath(data, "$.a.b[*]")).toEqual([{ c: 1 }, { c: 2 }]);
  });

  it("returns undefined for valid-but-missing paths", () => {
    expect(resolvePath(data, "$.a.nope")).toBeUndefined();
    expect(resolvePath(data, "$.list[9]")).toBeUndefined();
    expect(resolvePath(data, "$.list.length")).toBeUndefined();
    expect(resolvePath({ a: 1 }, "$.a[*]")).toBeUndefined();
    expect(resolvePath(null, "$.a")).toBeUndefined();
  });

  it("throws on malformed paths", () => {
    expect(() => resolvePath(data, "a.b")).toThrow();
    expect(() => resolvePath(data, "$.a[abc]")).toThrow();
    expect(() => resolvePath(data, "$.a[0")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// zod schemas
// ---------------------------------------------------------------------------

describe("requestTplSchema / responseMapSchema", () => {
  it("fills defaults and rejects unsupported methods", () => {
    expect(requestTplSchema.parse({ method: "GET" })).toEqual({
      method: "GET",
      path: "",
      headers: {},
      queryParams: {},
      body: null,
    });
    expect(requestTplSchema.safeParse({ method: "DELETE" }).success).toBe(false);
  });

  it("requires items and fields.item_id, and validates every json path", () => {
    expect(
      responseMapSchema.safeParse({ items: "$.docs", fields: {} }).success,
    ).toBe(false);
    expect(
      responseMapSchema.safeParse({ fields: { item_id: "$.id" } }).success,
    ).toBe(false);
    expect(
      responseMapSchema.safeParse({
        items: "docs",
        fields: { item_id: "$.id" },
      }).success,
    ).toBe(false);
    expect(
      responseMapSchema.safeParse({
        items: "$.a[abc]",
        fields: { item_id: "$.id" },
      }).success,
    ).toBe(false);
    expect(
      responseMapSchema.safeParse({
        items: "$.hits[*]",
        fields: {
          item_id: "$.id",
          imageUrl: "$.image_url",
          attrs: { color: "$.source.color" },
        },
      }).success,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// presets
// ---------------------------------------------------------------------------

describe("CONNECTOR_PRESETS", () => {
  it("exposes generic, elasticsearch and solr presets", () => {
    expect(CONNECTOR_PRESETS.map((preset) => preset.type)).toEqual([
      "generic",
      "elasticsearch",
      "solr",
    ]);
    for (const preset of CONNECTOR_PRESETS) {
      expect(requestTplSchema.safeParse(preset.requestTpl).success).toBe(true);
      expect(responseMapSchema.safeParse(preset.responseMap).success).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// fetchSearch — request assembly
// ---------------------------------------------------------------------------

describe("fetchSearch request assembly", () => {
  it("renders the generic preset GET and URL-encodes query params", async () => {
    const generic = CONNECTOR_PRESETS[0];
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ data: [] }));

    await fetchSearch(
      fetchFn,
      baseOpts({
        query: "phone & tablet",
        requestTpl: generic.requestTpl,
        responseMap: generic.responseMap,
      }),
    );

    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe("https://search.example.com/");
    expect(url.searchParams.get("q")).toBe("phone & tablet");
    expect(url.searchParams.get("size")).toBe("20");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
  });

  it("URL-encodes path variables so a query cannot open a query string", async () => {
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ items: [] }));
    await fetchSearch(
      fetchFn,
      baseOpts({
        query: "a?b#c d",
        requestTpl: {
          method: "GET",
          path: "/idx/{{query}}/_search",
          headers: {},
          queryParams: { q: "{{query}}" },
          body: null,
        },
      }),
    );
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/idx/a%3Fb%23c%20d/_search");
    expect(calls[0].url.split("?")).toHaveLength(2);
  });

  it("renders the ES preset POST body with {{query_json}} escaping", async () => {
    const es = CONNECTOR_PRESETS[1];
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ hits: { hits: [] } }));
    const query = 'phone "pro" \\ max\n500';

    await fetchSearch(
      fetchFn,
      baseOpts({
        query,
        size: 15,
        requestTpl: es.requestTpl,
        responseMap: es.responseMap,
      }),
    );

    expect(calls[0].url).toBe("https://search.example.com/_search");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      size: 15,
      query: { match: { title: query } },
    });
    expect(
      (calls[0].init.headers as Record<string, string>)["Content-Type"],
    ).toBe("application/json");
  });

  it("injects header and query auth and appends to an existing query string", async () => {
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ items: [] }));
    await fetchSearch(
      fetchFn,
      baseOpts({
        endpoint: "https://search.example.com/search?pretty=true",
        requestTpl: {
          method: "GET",
          path: "",
          headers: {},
          queryParams: { q: "{{query}}" },
          body: null,
        },
        auth: { type: "query", name: "api_key", value: "sekret" },
      }),
    );
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("pretty")).toBe("true");
    expect(url.searchParams.get("api_key")).toBe("sekret");

    // An auth name colliding with a template query param is replaced, not
    // appended, so the credential wins and is only sent once.
    await fetchSearch(
      fetchFn,
      baseOpts({
        requestTpl: {
          method: "GET",
          path: "",
          headers: {},
          queryParams: { api_key: "template-value", q: "{{query}}" },
          body: null,
        },
        auth: { type: "query", name: "api_key", value: "sekret" },
      }),
    );
    const collision = new URL(calls[1].url);
    expect(collision.searchParams.getAll("api_key")).toEqual(["sekret"]);

    await fetchSearch(
      fetchFn,
      baseOpts({
        auth: { type: "header", name: "Authorization", value: "Bearer sekret" },
      }),
    );
    expect(
      (calls[2].init.headers as Record<string, string>).Authorization,
    ).toBe("Bearer sekret");
  });
});

// ---------------------------------------------------------------------------
// fetchSearch — response mapping
// ---------------------------------------------------------------------------

describe("fetchSearch response mapping", () => {
  it("maps the generic preset with first-occurrence dedupe and deduped rank", async () => {
    const generic = CONNECTOR_PRESETS[0];
    const fixture = {
      data: [
        { id: "p1", title: "first" },
        { id: "p2", title: "second" },
        { id: "p1", title: "dupe" },
        { id: "p3" },
      ],
    };
    const { fetchFn } = stubFetch(() => jsonResponse(fixture));

    const result = await fetchSearch(
      fetchFn,
      baseOpts({ requestTpl: generic.requestTpl, responseMap: generic.responseMap }),
    );

    expect(result.rawJson).toBe(JSON.stringify(fixture));
    expect(result.items).toEqual([
      {
        item_id: "p1",
        title: "first",
        category: null,
        imageUrl: null,
        price: null,
        attrs: null,
        rank: 1,
      },
      {
        item_id: "p2",
        title: "second",
        category: null,
        imageUrl: null,
        price: null,
        attrs: null,
        rank: 2,
      },
      {
        item_id: "p3",
        title: null,
        category: null,
        imageUrl: null,
        price: null,
        attrs: null,
        rank: 3,
      },
    ]);
  });

  it("skips missing/empty item_id with a warning and coerces scalars", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fetchFn } = stubFetch(() =>
        jsonResponse({
          items: [
            { id: 7, title: { nested: true }, price: 99.5, in_stock: true },
            { title: "no id" },
            { id: "" },
          ],
        }),
      );
      const { items } = await fetchSearch(
        fetchFn,
        baseOpts({
          responseMap: {
            items: "$.items",
            fields: {
              item_id: "$.id",
              title: "$.title",
              price: "$.price",
              category: "$.in_stock",
            },
          },
        }),
      );

      expect(items).toEqual([
        {
          item_id: "7",
          title: null,
          category: "true",
          imageUrl: null,
          price: "99.5",
          attrs: null,
          rank: 1,
        },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("2");
    } finally {
      warn.mockRestore();
    }
  });

  it("extracts attrs (missing path → null) and treats an empty items array as legal", async () => {
    const { fetchFn } = stubFetch(() =>
      jsonResponse({ items: [{ id: "p1", spec: { color: "red" } }] }),
    );
    const { items } = await fetchSearch(
      fetchFn,
      baseOpts({
        responseMap: {
          items: "$.items",
          fields: {
            item_id: "$.id",
            attrs: { color: "$.spec.color", size: "$.spec.size" },
          },
        },
      }),
    );
    expect(items[0].attrs).toEqual({ color: "red", size: null });

    const empty = stubFetch(() => jsonResponse({ items: [] }));
    await expect(fetchSearch(empty.fetchFn, baseOpts())).resolves.toEqual({
      items: [],
      rawJson: '{"items":[]}',
    });
  });

  it("truncates to size items", async () => {
    const { fetchFn } = stubFetch(() =>
      jsonResponse({ items: [{ id: "a" }, { id: "b" }, { id: "c" }] }),
    );
    const { items } = await fetchSearch(fetchFn, baseOpts({ size: 2 }));
    expect(items.map((item) => item.item_id)).toEqual(["a", "b"]);
  });

  it("dedupes before slicing so repeats do not shrink a full page", async () => {
    const { fetchFn } = stubFetch(() =>
      jsonResponse({
        items: [{ id: "a" }, { id: "a" }, { id: "b" }, { id: "c" }],
      }),
    );
    const { items } = await fetchSearch(fetchFn, baseOpts({ size: 3 }));
    expect(items.map((item) => item.item_id)).toEqual(["a", "b", "c"]);
    expect(items.map((item) => item.rank)).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// fetchSearch — error paths
// ---------------------------------------------------------------------------

describe("fetchSearch error paths", () => {
  it("non-2xx → http_error carrying status", async () => {
    const { fetchFn } = stubFetch(() => jsonResponse({ error: "nope" }, 503));
    await expect(fetchSearch(fetchFn, baseOpts())).rejects.toMatchObject({
      name: "ConnectorError",
      code: "http_error",
      status: 503,
    });
  });

  it("fetch failure → fetch_failed with credential redacted in all encodings", async () => {
    const secret = "key with space&100%中文";
    const formEncoded = new URLSearchParams({ "": secret }).toString().slice(1);
    const { fetchFn } = stubFetch((url) => {
      throw new Error(
        `failed: ${url} | ${encodeURIComponent(secret)} | ${formEncoded} | ${secret}`,
      );
    });

    const err = await fetchSearch(
      fetchFn,
      baseOpts({ auth: { type: "query", name: "api_key", value: secret } }),
    ).catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).toMatchObject({ code: "fetch_failed" });
    const message = (err as ConnectorError).message;
    expect(message).not.toContain(secret);
    expect(message).not.toContain(encodeURIComponent(secret));
    expect(message).not.toContain(formEncoded);
    expect(message).toContain("[redacted]");
  });

  it("http_error message never contains the credential", async () => {
    const { fetchFn } = stubFetch(() => jsonResponse({}, 401));
    const err = await fetchSearch(
      fetchFn,
      baseOpts({
        auth: { type: "header", name: "Authorization", value: "secret123" },
      }),
    ).catch((error: unknown) => error);
    expect((err as ConnectorError).message).not.toContain("secret123");
  });

  it("invalid json → invalid_json", async () => {
    const { fetchFn } = stubFetch(
      () => new Response("<html>not json</html>", { status: 200 }),
    );
    await expect(fetchSearch(fetchFn, baseOpts())).rejects.toMatchObject({
      name: "ConnectorError",
      code: "invalid_json",
    });
  });

  it("items missing / not an array → mapping_error naming the path", async () => {
    const missing = stubFetch(() => jsonResponse({ other: [] }));
    await expect(fetchSearch(missing.fetchFn, baseOpts())).rejects.toThrow(
      /\$\.items/,
    );
    await expect(fetchSearch(missing.fetchFn, baseOpts())).rejects.toMatchObject(
      { code: "mapping_error" },
    );

    const notArray = stubFetch(() => jsonResponse({ items: { a: 1 } }));
    await expect(
      fetchSearch(notArray.fetchFn, baseOpts()),
    ).rejects.toMatchObject({ code: "mapping_error" });
  });

  it("invalid requestTpl / responseMap → invalid_config", async () => {
    const { fetchFn } = stubFetch(() => jsonResponse({ items: [] }));
    await expect(
      fetchSearch(
        fetchFn,
        baseOpts({
          requestTpl: { method: "DELETE" } as unknown as RequestTpl,
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_config" });
    await expect(
      fetchSearch(
        fetchFn,
        baseOpts({ responseMap: { fields: {} } as unknown as ResponseMap }),
      ),
    ).rejects.toMatchObject({ code: "invalid_config" });
  });

  it("times out while waiting for headers → fetch_failed", async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn } = stubFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            );
          }),
      );
      const promise = fetchSearch(fetchFn, baseOpts());
      const assertion = expect(promise).rejects.toMatchObject({
        code: "fetch_failed",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeout stays armed until the body is read → fetch_failed (not invalid_json)", async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn } = stubFetch((_url, init) => {
        return {
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init.signal?.addEventListener("abort", () =>
                reject(
                  new DOMException("The operation was aborted.", "AbortError"),
                ),
              );
            }),
        } as unknown as Response;
      });
      const promise = fetchSearch(fetchFn, baseOpts());
      const assertion = expect(promise).rejects.toMatchObject({
        code: "fetch_failed",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a custom timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn } = stubFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            );
          }),
      );
      const promise = fetchSearch(fetchFn, baseOpts({ timeoutMs: 50 }));
      const assertion = expect(promise).rejects.toMatchObject({
        code: "fetch_failed",
      });
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
