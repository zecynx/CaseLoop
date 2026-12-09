import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { queueJobs } from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

describe("queue_jobs", () => {
  it("stores and claims a pending job atomically", async () => {
    const { db } = createTestDatabase();
    await db.insert(queueJobs).values({
      id: "job-1",
      queue: "case-enrich",
      body: JSON.stringify({ caseId: "c1", tenantId: "t1" }),
      status: "pending",
      attempts: 0,
      availableAt: new Date(0),
    });
    const claimed = await db.runSql(sql`
      UPDATE queue_jobs SET status = 'running', attempts = attempts + 1
      WHERE id = 'job-1' AND status = 'pending'
    `);
    expect(claimed.changes).toBe(1);
    const [row] = await db
      .select()
      .from(queueJobs)
      .where(eq(queueJobs.id, "job-1"));
    expect(row?.status).toBe("running");
    expect(row?.attempts).toBe(1);
  });
});
