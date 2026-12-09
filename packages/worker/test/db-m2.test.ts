/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  cases,
  caseEvents,
  searchConnectors,
  snapshots,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("m2 schema", () => {
  it("case defaults are new/medium/0", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    await db.insert(cases).values({
      id,
      tenantId: crypto.randomUUID(),
      query: "defaults query",
      source: "manual",
    });

    const [row] = await db.select().from(cases).where(eq(cases.id, id));
    expect(row).toBeDefined();
    expect(row.status).toBe("new");
    expect(row.severity).toBe("medium");
    expect(row.recurrenceCount).toBe(0);
  });

  it("case_events references cases via FK", async () => {
    const db = createDb(testEnv);
    await expect(
      db.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId: crypto.randomUUID(), // does not exist
        actorType: "system",
        kind: "note",
      }),
    ).rejects.toThrow();
  });

  it("roundtrip connector + snapshot rows", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const connectorId = crypto.randomUUID();
    const snapshotId = crypto.randomUUID();

    await db.insert(searchConnectors).values({
      id: connectorId,
      tenantId, // no tenants row: tenant_id is not FK-enforced
      name: "Primary ES",
      type: "elasticsearch",
      endpoint: "https://es.example.com",
      authConfig: "enc:v1:iv:ct",
      requestTpl: '{"query":"{{query}}"}',
      responseMap: '{"items":"$.hits[*]"}',
    });

    await db.insert(snapshots).values({
      id: snapshotId,
      tenantId,
      caseId: null,
      connectorId,
      query: "roundtrip query",
      items: '[{"title":"hit"}]',
      rawJson: '{"raw":true}',
      diffSummary: null,
      trigger: "manual",
    });

    const [connector] = await db
      .select()
      .from(searchConnectors)
      .where(eq(searchConnectors.id, connectorId));
    expect(connector).toMatchObject({
      id: connectorId,
      tenantId,
      name: "Primary ES",
      type: "elasticsearch",
      endpoint: "https://es.example.com",
      requestTpl: '{"query":"{{query}}"}',
      responseMap: '{"items":"$.hits[*]"}',
    });

    const [snapshot] = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.id, snapshotId));
    expect(snapshot).toMatchObject({
      id: snapshotId,
      tenantId,
      caseId: null,
      connectorId,
      query: "roundtrip query",
      items: '[{"title":"hit"}]',
      rawJson: '{"raw":true}',
      truncated: false,
      diffSummary: null,
      trigger: "manual",
    });
  });
});
