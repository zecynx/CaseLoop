import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { tenants, users } from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

const user = {
  id: "user-1",
  email: "user@example.com",
  name: "User",
  passwordHash: "hash",
};

describe("core database port", () => {
  it("applies migrations and round-trips a user with Date timestamps", async () => {
    const { db } = createTestDatabase();

    await db.insert(tenants).values({ id: "tenant-1", name: "Tenant" });
    await db.insert(users).values(user);

    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.id));

    expect(row.email).toBe(user.email);
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("rejects a duplicate email", async () => {
    const { db } = createTestDatabase();
    await db.insert(users).values(user);

    await expect(
      db.insert(users).values({ ...user, id: "user-2" }),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("runs a unit of work and reports one change per statement", async () => {
    const { db } = createTestDatabase();

    const results = await db.unitOfWork((tx) => [
      tx.insert(tenants).values({ id: "tenant-2", name: "Second" }),
      tx.insert(users).values({ ...user, id: "user-2", email: "two@example.com" }),
    ]);

    expect(results).toEqual([{ changes: 1 }, { changes: 1 }]);

    const [tenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, "tenant-2"));
    const [created] = await db
      .select()
      .from(users)
      .where(eq(users.id, "user-2"));
    expect(tenant.name).toBe("Second");
    expect(created.email).toBe("two@example.com");
  });

  it("reports changes from raw SQL", async () => {
    const { db } = createTestDatabase();
    await db.insert(users).values(user);

    const result = await db.runSql(
      sql`UPDATE users SET name = ${"Renamed"} WHERE id = ${user.id}`,
    );

    expect(result).toEqual({ changes: 1 });
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.id));
    expect(row.name).toBe("Renamed");
  });
});
