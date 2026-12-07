import type { SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  attachDatabaseOps,
  type Database,
  type DatabaseOperations,
  type DrizzleDb,
} from "@caseloop/core/db/database";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { Env } from "../env";
import * as schema from "./schema";

export type { Database, DrizzleDb } from "@caseloop/core/db/database";

/**
 * D1 adapter surface: the portable port plus the raw driver handle. The extra
 * `run`/`all` exist only so unmodified worker tests that annotated a handle as
 * `DrizzleDb` keep compiling during A1; core only ever sees `Database`.
 */
export type WorkerDatabase = Database & DrizzleDb;

export function createDb(env: Env): WorkerDatabase {
  const db = drizzle(env.DB, {
    schema,
  }) as unknown as DrizzleD1Database<typeof schema>;

  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      const statements = build(db as unknown as DrizzleDb);
      if (statements.length === 0) return [];
      const results = await db.batch(
        statements as unknown as [
          BatchItem<"sqlite">,
          ...BatchItem<"sqlite">[],
        ],
      );
      return results.map((result) => ({ changes: result.meta.changes }));
    },
    async runSql(query) {
      const result = await db.run(query);
      return { changes: result.meta.changes };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return (await db.all(query)) as T[];
    },
  };

  return attachDatabaseOps(db as unknown as DrizzleDb, ops) as WorkerDatabase;
}
