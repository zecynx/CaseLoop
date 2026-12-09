import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { tenants } from "@caseloop/core/db/schema";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));

describe("sqlite database port", () => {
  it("migrates an empty database and roundtrips unitOfWork/runSql", async () => {
    const { raw, db } = openDatabase(":memory:");
    migrateDatabase(db, MIGRATIONS);
    await db.insert(tenants).values({ id: "t1", name: "T" });
    expect(await db.select().from(tenants)).toHaveLength(1);
    const result = await db.runSql(sql`UPDATE tenants SET name = 'T2' WHERE id = 't1'`);
    expect(result.changes).toBe(1);
    raw.close();
  });

  it("applies migrations idempotently", () => {
    const { raw, db } = openDatabase(":memory:");
    migrateDatabase(db, MIGRATIONS);
    const applied = raw
      .prepare("select count(*) as n from __drizzle_migrations")
      .get() as { n: number };
    expect(applied.n).toBeGreaterThan(0);
    expect(() => migrateDatabase(db, MIGRATIONS)).not.toThrow();
    expect(
      (raw.prepare("select count(*) as n from __drizzle_migrations").get() as { n: number }).n,
    ).toBe(applied.n);
    raw.close();
  });

  it("rolls back the whole unit of work on failure", async () => {
    const { raw, db } = openDatabase(":memory:");
    migrateDatabase(db, MIGRATIONS);
    await expect(
      db.unitOfWork((tx) => [
        tx.insert(tenants).values({ id: "dup", name: "first" }),
        tx.insert(tenants).values({ id: "dup", name: "second" }),
      ]),
    ).rejects.toThrow();
    expect(await db.select().from(tenants).where(eq(tenants.id, "dup"))).toHaveLength(0);
    raw.close();
  });

  it("maps changes and raw sql through the port", async () => {
    const { raw, db } = openDatabase(":memory:");
    migrateDatabase(db, MIGRATIONS);
    const results = await db.unitOfWork((tx) => [
      tx.insert(tenants).values({ id: "a", name: "A" }),
      tx.insert(tenants).values({ id: "b", name: "B" }),
    ]);
    expect(results).toEqual([{ changes: 1 }, { changes: 1 }]);
    expect(
      await db.allSql<{ name: string }>(sql`select "name" from "tenants" where "id" = 'a'`),
    ).toEqual([{ name: "A" }]);
    raw.close();
  });

  it("adds nullable case variant columns", () => {
    const { raw, db } = openDatabase(":memory:");
    migrateDatabase(db, MIGRATIONS);
    const columns = raw.prepare("pragma table_info(cases)").all() as Array<{
      name: string;
      notnull: number;
    }>;
    expect(columns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "variant_id", notnull: 0 }),
        expect.objectContaining({ name: "variant_key", notnull: 0 }),
      ]),
    );
    const indexes = raw.prepare("pragma index_list(cases)").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        "cases_tenant_variant_idx",
        "cases_tenant_variant_key_idx",
      ]),
    );
    raw.close();
  });

  it("enables WAL and foreign keys", () => {
    const { raw } = openDatabase(":memory:");
    expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(raw.pragma("busy_timeout", { simple: true })).toBe(5000);
    raw.close();
  });

  it("creates parent directories and enables WAL for a file database", () => {
    const dir = mkdtempSync(join(tmpdir(), "caseloop-db-"));
    try {
      const { raw } = openDatabase(join(dir, "nested", "caseloop.db"));
      expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
      raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
