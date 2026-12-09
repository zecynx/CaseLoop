import type Database from "better-sqlite3";
import type { SessionStore } from "@caseloop/core";

const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at);
`;

export type SqliteHandle = Database.Database;

export function ensureSessionSchema(raw: SqliteHandle): void {
  raw.exec(SCHEMA);
}

interface SessionRow {
  data: string;
  expires_at: number;
}

export function createSessionStore(
  raw: SqliteHandle,
  opts?: { now?: () => number },
): SessionStore {
  const now = opts?.now ?? Date.now;

  const select = raw.prepare(
    "SELECT data, expires_at FROM sessions WHERE token = ?",
  );
  const upsert = raw.prepare(
    `INSERT INTO sessions (token, data, expires_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET
       data = excluded.data,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  );
  const remove = raw.prepare("DELETE FROM sessions WHERE token = ?");

  return {
    async get(key) {
      const row = select.get(key) as SessionRow | undefined;
      if (row === undefined) return null;
      if (row.expires_at <= now()) {
        remove.run(key);
        return null;
      }
      return row.data;
    },

    async put(key, value, options) {
      const at = now();
      const ttlSeconds = options?.expirationTtl ?? DEFAULT_TTL_SECONDS;
      upsert.run(key, value, at + ttlSeconds * 1000, at);
    },

    async delete(key) {
      remove.run(key);
    },
  };
}
