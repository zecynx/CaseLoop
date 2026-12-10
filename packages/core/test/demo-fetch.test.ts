import { describe, expect, it, vi } from "vitest";
import { createDemoFetch } from "../src/demo/fetch";

const BASE = "https://demo.example.com";

describe("createDemoFetch", () => {
  it("serves the demo search fixture without a network call", async () => {
    const fallback = vi.fn(async () => new Response("fallback"));
    const fetchFn = createDemoFetch(BASE, fallback);
    const res = await fetchFn(`${BASE}/api/demo/search?q=%E6%97%A0%E7%BA%BF%E8%93%9D%E7%89%99%E8%80%B3%E6%9C%BA&size=5`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(5);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("serves the demo LLM fixture without a network call", async () => {
    const fallback = vi.fn(async () => new Response("fallback"));
    const fetchFn = createDemoFetch(BASE, fallback);
    const res = await fetchFn(`${BASE}/api/demo/llm/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: "你是电商搜索 badcase 归因助手。" },
          { role: "user", content: "```json\n{\"query\":\"无线蓝牙耳机\"}\n```" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(JSON.parse(body.choices[0].message.content).category).toBe("召回");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("returns 400 for non-object LLM bodies", async () => {
    const fallback = vi.fn(async () => new Response("fallback"));
    const fetchFn = createDemoFetch(BASE, fallback);
    for (const body of ["null", "[]", "true"]) {
      const res = await fetchFn(`${BASE}/api/demo/llm/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
    expect(fallback).not.toHaveBeenCalled();
  });

  it("delegates unrelated URLs to the fallback fetch", async () => {
    const fallback = vi.fn(async () => new Response("ok"));
    const fetchFn = createDemoFetch(BASE, fallback);
    const res = await fetchFn("https://search.example.com/api/search?q=x");
    expect(await res.text()).toBe("ok");
    expect(fallback).toHaveBeenCalledOnce();
  });
});
