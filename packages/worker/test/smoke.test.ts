/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { SELF } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";

describe("smoke", () => {
  it("GET /api/health returns ok", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("worker entrypoint", () => {
  // Miniflare has no ASSETS binding, so delegation is exercised with a fake
  // env stub rather than through SELF.
  it("routes /api/* to Hono and everything else to ASSETS", async () => {
    const assetFetch = vi.fn(
      async () => new Response("asset-marker", { status: 200 }),
    );
    const fakeEnv = { ASSETS: { fetch: assetFetch } } as unknown as Env;
    const ctx = {} as ExecutionContext;

    const api = await worker.fetch(
      new Request("https://example.com/api/health"),
      fakeEnv,
      ctx,
    );
    expect(api.status).toBe(200);
    expect(await api.json()).toEqual({ ok: true });
    expect(assetFetch).not.toHaveBeenCalled();

    const asset = await worker.fetch(
      new Request("https://example.com/anything"),
      fakeEnv,
      ctx,
    );
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("asset-marker");
    expect(assetFetch).toHaveBeenCalledTimes(1);
  });
});
