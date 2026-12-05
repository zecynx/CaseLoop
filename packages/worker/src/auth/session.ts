import { generateToken } from "./crypto";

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
  kv: KVNamespace,
  token: string,
  session: SessionData,
): Promise<void> {
  await kv.put(sessionKey(token), JSON.stringify(session), {
    expirationTtl: SESSION_TTL_SECONDS,
  });
}

export async function createSession(
  kv: KVNamespace,
  data: Omit<SessionData, "lastRenewedAt">,
): Promise<string> {
  const token = generateToken();
  // Initialize lastRenewedAt to the epoch rather than Date.now() so the first
  // read is always eligible for renewal. This makes the sliding TTL extend on
  // first use; the renewal throttle suppresses writes for the next hour.
  await writeSession(kv, token, {
    userId: data.userId,
    tenantId: data.tenantId,
    lastRenewedAt: 0,
  });
  return token;
}

export async function readSession(
  kv: KVNamespace,
  token: string,
): Promise<SessionData | null> {
  const raw = await kv.get(sessionKey(token));
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as SessionData;
  } catch {
    // A corrupt value must behave like a missing session.
    return null;
  }
}

export async function readSessionWithRenewal(
  kv: KVNamespace,
  token: string,
): Promise<{ session: SessionData; renewed: boolean } | null> {
  const session = await readSession(kv, token);
  if (session === null) return null;

  const now = Date.now();
  if (now - session.lastRenewedAt < SESSION_RENEWAL_INTERVAL_MS) {
    return { session, renewed: false };
  }

  const renewedSession: SessionData = { ...session, lastRenewedAt: now };
  try {
    await writeSession(kv, token, renewedSession);
  } catch (error) {
    // Renewal is best-effort: keep serving the valid session if the write
    // fails (for example, KV's per-key write rate limit).
    console.error("session renewal failed", error);
    return { session, renewed: false };
  }
  return { session: renewedSession, renewed: true };
}

export async function destroySession(
  kv: KVNamespace,
  token: string,
): Promise<void> {
  await kv.delete(sessionKey(token));
}
