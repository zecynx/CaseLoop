import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { useDemoStore } from "./demo";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: vi.fn() };
});

const apiMock = vi.mocked(api);

describe("demo store", () => {
  beforeEach(() => { setActivePinia(createPinia()); apiMock.mockReset(); });

  it("loads demo status once and caches it", async () => {
    apiMock.mockResolvedValueOnce({ demo: true, resetCron: "47 3 * * *" });
    const store = useDemoStore();
    await store.load();
    await store.load();
    expect(store.demo).toBe(true);
    expect(apiMock).toHaveBeenCalledOnce();
  });

  it("degrades to non-demo on failure", async () => {
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const store = useDemoStore();
    await store.load();
    expect(store.demo).toBe(false);
  });
});
