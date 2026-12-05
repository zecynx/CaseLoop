import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api/client";
import { useAuthStore, type MeResponse } from "./auth";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: vi.fn() };
});

const apiMock = vi.mocked(api);

function me(id: string): MeResponse {
  return {
    user: { id, email: `${id}@example.com`, name: id.toUpperCase() },
    tenant: { id: "tenant-1", name: "Test Team" },
    role: "tenant_admin",
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("auth store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    apiMock.mockReset();
  });

  it("fetchMe caches the first successful response", async () => {
    apiMock.mockResolvedValueOnce(me("user-a"));
    const auth = useAuthStore();

    await auth.fetchMe();
    await auth.fetchMe();

    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(auth.user?.id).toBe("user-a");
    expect(auth.tenant?.id).toBe("tenant-1");
    expect(auth.role).toBe("tenant_admin");
  });

  it("refreshUser ignores stale responses via seq", async () => {
    const stale = deferred<MeResponse>();
    const latest = deferred<MeResponse>();
    apiMock
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(latest.promise);
    const auth = useAuthStore();

    const first = auth.refreshUser();
    const second = auth.refreshUser();

    // The newer request resolves first; the older request must not overwrite it.
    latest.resolve(me("user-new"));
    await second;
    stale.resolve(me("user-old"));
    await first;

    expect(auth.user?.id).toBe("user-new");
  });

  it("a stale 401 does not clear a newer session", async () => {
    const stale = deferred<MeResponse>();
    apiMock.mockReturnValueOnce(stale.promise);
    const auth = useAuthStore();

    const first = auth.refreshUser();

    apiMock.mockResolvedValueOnce(me("user-new"));
    await auth.refreshUser();

    stale.reject(new ApiError(401, "unauthorized"));
    await first;

    expect(auth.user?.id).toBe("user-new");
  });

  it("logout increments seq and clears user, even with an in-flight refresh", async () => {
    apiMock.mockResolvedValueOnce(me("user-a"));
    const auth = useAuthStore();
    await auth.fetchMe();

    const pending = deferred<MeResponse>();
    apiMock.mockReturnValueOnce(pending.promise);
    const refresh = auth.refreshUser();

    apiMock.mockResolvedValueOnce(undefined);
    await auth.logout();

    expect(auth.user).toBeNull();
    expect(auth.tenant).toBeNull();
    expect(auth.role).toBeNull();

    // A response from before logout must not repopulate the store.
    pending.resolve(me("user-late"));
    await refresh;

    expect(auth.user).toBeNull();
    expect(auth.tenant).toBeNull();
    expect(auth.role).toBeNull();
  });

  it("fetchMe reloads after logout", async () => {
    apiMock.mockResolvedValueOnce(me("user-a"));
    const auth = useAuthStore();
    await auth.fetchMe();

    apiMock.mockResolvedValueOnce(undefined);
    await auth.logout();

    apiMock.mockResolvedValueOnce(me("user-b"));
    await auth.fetchMe();

    expect(auth.user?.id).toBe("user-b");
    expect(apiMock).toHaveBeenCalledTimes(3);
  });
});
