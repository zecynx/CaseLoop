import { defineStore } from "pinia";
import { ref } from "vue";
import { ApiError, api } from "../api/client";

export type Role = "tenant_admin" | "member" | "viewer";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

export interface AuthTenant {
  id: string;
  name: string;
}

export interface MeResponse {
  user: AuthUser;
  tenant: AuthTenant;
  role: Role;
}

export interface Credentials {
  email: string;
  password: string;
}

export interface RegisterInput extends Credentials {
  name: string;
}

export const useAuthStore = defineStore("auth", () => {
  const user = ref<AuthUser | null>(null);
  const tenant = ref<AuthTenant | null>(null);
  const role = ref<Role | null>(null);

  // Monotonic request sequence: only the newest /me response may mutate state,
  // so a slow stale request can never overwrite a newer login/logout result.
  let meRequestSeq = 0;
  let meLoaded = false;
  let setupKnown: boolean | null = null;

  function clear() {
    user.value = null;
    tenant.value = null;
    role.value = null;
  }

  /** Load the current user once; later calls reuse the cached result. */
  async function fetchMe(): Promise<void> {
    if (meLoaded) return;
    await refreshUser();
  }

  /** Re-fetch the current user, ignoring responses older than the latest call. */
  async function refreshUser(): Promise<MeResponse | null> {
    const seq = ++meRequestSeq;
    try {
      const me = await api<MeResponse>("/api/auth/me");
      if (seq === meRequestSeq) {
        user.value = me.user;
        tenant.value = me.tenant;
        role.value = me.role;
        meLoaded = true;
      }
      return me;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) {
        throw error;
      }
      if (seq === meRequestSeq) {
        clear();
        meLoaded = true;
      }
      return null;
    }
  }

  async function login(credentials: Credentials): Promise<void> {
    await api<{ ok: true }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(credentials),
    });
    await refreshUser();
  }

  async function register(input: RegisterInput): Promise<void> {
    await api<{ ok: true }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
    });
    setupKnown = false;
    await refreshUser();
  }

  async function logout(): Promise<void> {
    // Invalidate in-flight /me requests before clearing so a late response
    // cannot repopulate the store.
    meRequestSeq += 1;
    clear();
    meLoaded = false;
    try {
      await api<void>("/api/auth/logout", { method: "POST" });
    } catch {
      // Local state is already cleared; a failed logout must not trap the user.
    }
  }

  /** Whether the instance still needs its first-tenant bootstrap. */
  async function needsSetup(): Promise<boolean> {
    if (setupKnown !== null) return setupKnown;
    const status = await api<{ needsSetup: boolean }>("/api/setup/status");
    setupKnown = status.needsSetup;
    return setupKnown;
  }

  return {
    user,
    tenant,
    role,
    fetchMe,
    refreshUser,
    login,
    register,
    logout,
    needsSetup,
  };
});
