import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function app(demo: boolean) {
  const services: CoreServices = {
    db: createTestDatabase().db,
    sessions: { get: async () => null, put: async () => {}, delete: async () => {} },
    passwords: { hash: async (p) => `h:${p}`, verify: async () => true },
    config: { demoMode: demo },
    queues: {},
  };
  return createApp(() => services);
}

describe("demo data source routes", () => {
  it("404s outside demo mode", async () => {
    const a = app(false);
    expect((await a.request("/api/demo/search?q=x")).status).toBe(404);
    expect((await a.request("/api/demo/llm/v1/chat/completions", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("serves search and rejects a missing q", async () => {
    const a = app(true);
    const ok = await a.request("/api/demo/search?q=%E6%97%A0%E7%BA%BF%E8%93%9D%E7%89%99%E8%80%B3%E6%9C%BA&size=5");
    expect(ok.status).toBe(200);
    expect((await ok.json() as { data: unknown[] }).data).toHaveLength(5);
    expect(ok.headers.get("cache-control")).toContain("no-store");
    expect((await a.request("/api/demo/search")).status).toBe(400);
  });

  it("serves an OpenAI-compatible completion and rejects bad JSON", async () => {
    const a = app(true);
    const res = await a.request("/api/demo/llm/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "system", content: "badcase 归因助手" }, { role: "user", content: "```json\n{\"query\":\"无线蓝牙耳机\"}\n```" }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { choices: { message: { content: string } }[] };
    expect(JSON.parse(body.choices[0].message.content).category).toBe("召回");
    expect((await a.request("/api/demo/llm/v1/chat/completions", { method: "POST", body: "{" })).status).toBe(400);
  });

  it("rejects non-object JSON bodies with 400", async () => {
    const a = app(true);
    for (const body of ["null", "[]", "true"]) {
      const res = await a.request("/api/demo/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
  });
});
