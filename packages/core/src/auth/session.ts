import type { SessionStore } from "../runtime/services";
import { generateToken } from "./token";

export const SESSION_TTL_SECONDS = 604800;
export const SESSION_RENEWAL_INTERVAL_MS = 3_600_000;

export interface SessionData {
  userId: string;
  tenantId: string;
  lastRenewedAt: number;
}

function sessionKey(token: string): string {
  return `sess:${token}`;
}

async function writeSession(
  store: SessionStore,
  token: string,
  session: SessionData,
): Promise<void> {
  await store.put(sessionKey(token), JSON.stringify(session), {
    expirationTtl: SESSION_TTL_SECONDS,
  });
}

export async function createSession(
  store: SessionStore,
  data: Omit<SessionData, "lastRenewedAt">,
): Promise<string> {
  const token = generateToken();
  // Initialize lastRenewedAt to the epoch rather than Date.now() so the first
  // read is always eligible for renewal. This makes the sliding TTL extend on
  // first use; the renewal throttle suppresses writes for the next hour.
  await writeSession(store, token, {
    userId: data.userId,
    tenantId: data.tenantId,
    lastRenewedAt: 0,
  });
  return token;
}

export async function readSession(
  store: SessionStore,
  token: string,
): Promise<SessionData | null> {
  const raw = await store.get(sessionKey(token));
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as SessionData;
  } catch {
    // A corrupt value must behave like a missing session.
    return null;
  }
}

export async function readSessionWithRenewal(
  store: SessionStore,
  token: string,
): Promise<{ session: SessionData; renewed: boolean } | null> {
  const session = await readSession(store, token);
  if (session === null) return null;

  const now = Date.now();
  if (now - session.lastRenewedAt < SESSION_RENEWAL_INTERVAL_MS) {
    return { session, renewed: false };
  }

  const renewedSession: SessionData = { ...session, lastRenewedAt: now };
  try {
    await writeSession(store, token, renewedSession);
  } catch (error) {
    // Renewal is best-effort: keep serving the valid session if the write
    // fails (for example, KV's per-key write rate limit).
    console.error("session renewal failed", error);
    return { session, renewed: false };
  }
  return { session: renewedSession, renewed: true };
}

export async function destroySession(
  store: SessionStore,
  token: string,
): Promise<void> {
  await store.delete(sessionKey(token));
}
