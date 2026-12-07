import Database from "better-sqlite3";
import type { SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { fileURLToPath } from "node:url";
import {
  attachDatabaseOps,
  type Database as CoreDatabase,
  type DatabaseOperations,
  type DrizzleDb,
} from "../../src/db/database";
import * as schema from "../../src/db/schema";

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

export interface TestDatabase {
  db: CoreDatabase;
  sqlite: Database.Database;
}

/**
 * Node-side test handle: a real SQLite database migrated with the same
 * drizzle files the Worker uses, behind the platform-neutral Database port.
 */
export function createTestDatabase(): TestDatabase {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");

  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });

  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      return db.transaction((tx) => {
        const statements = build(tx as unknown as DrizzleDb);
        return statements.map((statement) => {
          const result = (
            statement as unknown as { run: () => { changes?: number } }
          ).run();
          return { changes: result.changes ?? 0 };
        });
      });
    },
    async runSql(query: SQLWrapper) {
      return { changes: db.run(query).changes };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return db.all(query) as T[];
    },
  };

  return {
    db: attachDatabaseOps(db as unknown as DrizzleDb, ops),
    sqlite,
  };
}
