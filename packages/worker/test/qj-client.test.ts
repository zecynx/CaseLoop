import { describe, expect, it } from "vitest";
import {
  QjError,
  qjCreateRound,
  qjEnsureQuery,
  qjImportResults,
  qjMetrics,
  qjProgress,
  qjStartRound,
  type QjConfig,
} from "@caseloop/core/qj/client";
import type { NormalizedItem } from "@caseloop/core/connector/rest";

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
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return impl(url, requestInit);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const config: QjConfig = {
  baseUrl: "https://qj.example.com/",
  projectId: "project-1",
  token: "qj-secret-token",
  judgingMode: "llm_panel",
  llmConfigIds: ["llm-a", "llm-b"],
};

function item(id: string): NormalizedItem {
  return {
    item_id: id,
    title: `Product ${id}`,
    category: "鞋类",
    imageUrl: null,
    price: "199",
    attrs: null,
    rank: 1,
  };
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

describe("queryjudge client", () => {
  it("imports a query as a jsonl payload with Bearer auth and a timeout", async () => {
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ imported: 1 }));

    await qjEnsureQuery(config, "蓝牙耳机", fetchFn);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe(
      "https://qj.example.com/v1/projects/project-1/queries/import",
    );
    expect(call.init.method).toBe("POST");
    expect(call.init.signal).toBeDefined();
    const headers = call.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer qj-secret-token");
    expect(headers["content-type"]).toBe("application/json");
    expect(bodyOf(call)).toEqual({
      format: "jsonl",
      content: JSON.stringify({ text: "蓝牙耳机" }),
    });
  });

  it("creates a round and returns its id", async () => {
    const { fetchFn, calls } = stubFetch(() =>
      jsonResponse({ round: { id: "round-1" } }, 201),
    );

    const roundId = await qjCreateRound(config, "CaseLoop run-1", fetchFn);

    expect(roundId).toBe("round-1");
    expect(calls[0].url).toBe(
      "https://qj.example.com/v1/projects/project-1/rounds",
    );
    expect(bodyOf(calls[0])).toEqual({
      name: "CaseLoop run-1",
      judging: { mode: "llm_panel", llm_config_ids: ["llm-a", "llm-b"] },
    });
  });

  it("imports candidate results as ranked jsonl rows", async () => {
    const { fetchFn, calls } = stubFetch(() => jsonResponse({ imported: 2 }, 201));

    await qjImportResults(config, "round/1", [item("a"), item("b")], "蓝牙耳机", fetchFn);

    expect(calls[0].url).toBe(
      "https://qj.example.com/v1/rounds/round%2F1/import-results",
    );
    const body = bodyOf(calls[0]);
    expect(body.format).toBe("jsonl");
    const rows = String(body.content)
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toEqual([
      {
        query: "蓝牙耳机",
        product_id: "a",
        title: "Product a",
        rank: 1,
        category: "鞋类",
        price: "199",
      },
      {
        query: "蓝牙耳机",
        product_id: "b",
        title: "Product b",
        rank: 2,
        category: "鞋类",
        price: "199",
      },
    ]);
  });

  it("starts a round, reads progress, and reads metrics", async () => {
    const { fetchFn, calls } = stubFetch((url) => {
      if (url.endsWith("/start")) return jsonResponse({ round: { id: "r1" } });
      if (url.endsWith("/progress")) {
        return jsonResponse({ status: "done", percent: 100 });
      }
      return jsonResponse({ ndcg: { "5": 0.8 } });
    });

    await qjStartRound(config, "r1", fetchFn);
    await expect(qjProgress(config, "r1", fetchFn)).resolves.toEqual({
      status: "done",
      percent: 100,
    });
    await expect(qjMetrics(config, "r1", fetchFn)).resolves.toEqual({
      ndcg: { "5": 0.8 },
    });

    expect(calls.map((call) => call.url)).toEqual([
      "https://qj.example.com/v1/rounds/r1/start",
      "https://qj.example.com/v1/rounds/r1/progress",
      "https://qj.example.com/v1/rounds/r1/metrics",
    ]);
  });

  it("maps non-2xx responses to QjError with the upstream code", async () => {
    const { fetchFn } = stubFetch(() =>
      jsonResponse({ error: "invalid_llm_config" }, 400),
    );

    await expect(qjStartRound(config, "r1", fetchFn)).rejects.toMatchObject({
      status: 400,
      code: "invalid_llm_config",
    });
  });

  it("falls back to http_<status> when the error body has no code", async () => {
    const { fetchFn } = stubFetch(() => new Response("boom", { status: 503 }));

    await expect(qjProgress(config, "r1", fetchFn)).rejects.toMatchObject({
      status: 503,
      code: "http_503",
    });
  });
});
