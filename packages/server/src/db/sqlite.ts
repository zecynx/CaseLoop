import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  attachDatabaseOps,
  type Database as PortDatabase,
  type DatabaseOperations,
  type DrizzleDb,
} from "@caseloop/core";
import * as schema from "@caseloop/core/db/schema";

export type SqliteHandle = Database.Database;

export interface SqliteDatabase {
  raw: SqliteHandle;
  db: PortDatabase;
}

export function openDatabase(path: string): SqliteDatabase {
  mkdirSync(dirname(path), { recursive: true });

  const raw = new Database(path);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");

  const orm = drizzle(raw, { schema });

  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      const statements = build(orm as unknown as DrizzleDb);
      if (statements.length === 0) return [];
      const results = raw.transaction(() =>
        statements.map((statement) =>
          (statement as unknown as { run(): { changes: number } }).run(),
        ),
      )();
      return results.map((result) => ({ changes: result.changes }));
    },
    async runSql(query) {
      return { changes: orm.run(query).changes };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return orm.all(query) as T[];
    },
  };

  return { raw, db: attachDatabaseOps(orm as unknown as DrizzleDb, ops) };
}

export function migrateDatabase(
  db: PortDatabase,
  migrationsDir: string,
): void {
  migrate(db as unknown as BetterSQLite3Database<typeof schema>, {
    migrationsFolder: migrationsDir,
  });
}
