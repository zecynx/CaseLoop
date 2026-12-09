/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import type { SnapshotDto } from "@caseloop/core/actions/snapshot";
import { runSnapshotRetention, SNAPSHOT_KEEP } from "@caseloop/core/cron/cleanup";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  searchConnectors,
  snapshots,
} from "@caseloop/core/db/schema";
import type { CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env } from "../src/env";
import { handleScheduled } from "../src/index";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

// Valid test-only key material; never asserted in a response or error.
const HEX_KEY = "0123456789abcdef".repeat(4);
const SECRET = "snapshot-secret";

const tenantA = "tenant-snapshots-a";
const tenantB = "tenant-snapshots-b";

interface ConnectorDto {
  id: string;
}

interface SnapshotListOutput {
  rows: SnapshotDto[];
  nextCursor?: string;
}

function makeActor(
  tenantId: string,
  role: "tenant_admin" | "member" | "viewer" = "tenant_admin",
  userId = "user-1",
): Actor {
  return { type: "user", userId, tenantId, role, authMethod: "session", scopes: ["*"] };
}

function base(fetchFn?: typeof fetch) {
  return {
    db,
    services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
    passwords: passwordHasher,
    fetchFn,
  };
}

function run(
  actor: Actor,
  name: string,
  input: unknown,
  fetchFn?: typeof fetch,
): Promise<unknown> {
  return dispatchAction(base(fetchFn), actor, name, input);
}

async function createConnector(actor: Actor): Promise<ConnectorDto> {
  return (await run(actor, "connector.create", {
    name: "Snapshot search",
    type: "generic",
    endpoint: "https://search.example.com",
    authConfig: { type: "header", name: "X-API-Key", value: SECRET },
    requestTpl: {
      method: "GET",
      path: "/search",
      headers: {},
      queryParams: { q: "{{query}}", size: "{{size}}" },
      body: null,
    },
    responseMap: {
      items: "$.items",
      fields: { item_id: "$.id", title: "$.title" },
    },
  })) as ConnectorDto;
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    impl(String(input), init ?? {})) as typeof fetch;
}

function stubSequenceFetch(
  responses: Array<() => Promise<Response> | Response>,
): typeof fetch {
  let index = 0;
  return stubFetch(() => {
    const factory = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return factory();
  });
}

function snapshotInsert(
  id: string,
  overrides: Partial<typeof snapshots.$inferInsert> = {},
): typeof snapshots.$inferInsert {
  return {
    id,
    tenantId: tenantA,
    caseId: null,
    connectorId: "connector-1",
    query: "snapshot query",
    items: JSON.stringify([
      {
        item_id: "item-1",
        title: "Item 1",
        category: null,
        imageUrl: null,
        price: null,
        attrs: null,
        rank: 1,
      },
    ]),
    rawJson: "{}",
    truncated: false,
    diffSummary: null,
    trigger: "manual",
    ...overrides,
  };
}

/** D1 caps bound variables per statement, so bulk test inserts are chunked. */
async function insertSnapshots(
  rows: Array<typeof snapshots.$inferInsert>,
): Promise<void> {
  const chunkSize = 8; // 11 columns × 8 = 88 bound variables (< D1's 100)
  for (let index = 0; index < rows.length; index += chunkSize) {
    await db.insert(snapshots).values(rows.slice(index, index + chunkSize));
  }
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(snapshots);
  await db.delete(caseEvents);
  await db.delete(cases);
  await db.delete(searchConnectors);
  await db.delete(auditLogs);
});

describe("snapshot actions", () => {
  it("capture stores normalized items; first diffSummary is null, second has added/removed", async () => {
    const actor = makeActor(tenantA);
    const connector = await createConnector(actor);

    const firstFetch = stubFetch(() =>
      jsonResponse({
        items: [
          { id: "a", title: "A" },
          { id: "b", title: "B" },
          { id: "c", title: "C" },
        ],
      }),
    );
    const first = (await run(
      actor,
      "snapshot.capture",
      { connectorId: connector.id, query: "phone" },
      firstFetch,
    )) as SnapshotDto;

    expect(first).toMatchObject({
      tenantId: tenantA,
      caseId: null,
      connectorId: connector.id,
      query: "phone",
      truncated: false,
      diffSummary: null,
      trigger: "manual",
    });
    expect(first.items.map((item) => [item.item_id, item.rank])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    expect(first.rawJson).toContain('"items"');

    // Same group, different result order plus one addition/removal.
    const secondFetch = stubFetch(() =>
      jsonResponse({
        items: [
          { id: "b", title: "B" },
          { id: "a", title: "A" },
          { id: "d", title: "D" },
        ],
      }),
    );
    const second = (await run(
      actor,
      "snapshot.capture",
      { connectorId: connector.id, query: "phone", trigger: "enrichment" },
      secondFetch,
    )) as SnapshotDto;

    expect(second.trigger).toBe("enrichment");
    expect(second.diffSummary).toEqual({
      added: ["d"],
      removed: ["c"],
      rankChanged: [
        { item_id: "b", from: 2, to: 1 },
        { item_id: "a", from: 1, to: 2 },
      ],
      total: { before: 3, after: 3 },
    });
  });

  it("raw json over cap is truncated and flagged", async () => {
    const actor = makeActor(tenantA);
    const connector = await createConnector(actor);
    const huge = "x".repeat(262_144 + 1_000);

    const fetchFn = stubFetch(() =>
      jsonResponse({
        items: [{ id: "a", title: "A" }],
        padding: huge,
      }),
    );
    const captured = (await run(
      actor,
      "snapshot.capture",
      { connectorId: connector.id, query: "big raw" },
      fetchFn,
    )) as SnapshotDto;

    expect(captured.truncated).toBe(true);
    expect(captured.rawJson).not.toBeNull();
    expect(new TextEncoder().encode(captured.rawJson ?? "").length).toBeLessThanOrEqual(
      262_144,
    );

    const [row] = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.id, captured.id));
    expect(row?.truncated).toBe(true);
    expect(new TextEncoder().encode(row?.rawJson ?? "").length).toBeLessThanOrEqual(
      262_144,
    );
  });

  it("capture with caseId writes timeline event; cross-tenant caseId → 404", async () => {
    const admin = makeActor(tenantA, "tenant_admin");
    const member = makeActor(tenantA, "member");
    const created = (await run(member, "case.create", {
      query: "phone",
    })) as CaseDto;
    const connector = await createConnector(admin);

    const fetchFn = stubFetch(() =>
      jsonResponse({ items: [{ id: "a", title: "A" }] }),
    );
    const captured = (await run(
      member,
      "snapshot.capture",
      { connectorId: connector.id, query: "phone", caseId: created.id },
      fetchFn,
    )) as SnapshotDto;

    expect(captured.caseId).toBe(created.id);

    const detail = (await run(member, "case.get", {
      id: created.id,
    })) as CaseDto;
    expect(detail.events).toHaveLength(1);
    expect(detail.events?.[0]).toMatchObject({
      kind: "snapshot",
      actorType: "user",
      actorId: "user-1",
    });
    expect(detail.events?.[0]?.payload).toMatchObject({
      snapshotId: captured.id,
    });

    // A case belonging to tenant A is invisible to tenant B, even though the
    // capture already resolved a valid tenant-B connector.
    const foreign = makeActor(tenantB);
    const foreignConnector = await createConnector(foreign);
    await expect(
      run(
        foreign,
        "snapshot.capture",
        {
          connectorId: foreignConnector.id,
          query: "phone",
          caseId: created.id,
        },
        fetchFn,
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const foreignRows = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.tenantId, tenantB));
    expect(foreignRows).toHaveLength(0);
  });

  it("retention keeps latest 10 per group and is idempotent", async () => {
    const tenant = tenantA;
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    await db.insert(cases).values({
      id: "case-retention",
      tenantId: tenant,
      query: "retention query",
      source: "manual",
      createdAt: new Date(baseMs),
      updatedAt: new Date(baseMs),
    });

    // Case group: 13 snapshots, all under the same (tenant, caseId) even
    // though connector/query vary — the case dimension wins.
    const caseIds: string[] = [];
    for (let index = 0; index < 13; index += 1) {
      const id = `case-snap-${String(index).padStart(2, "0")}`;
      caseIds.push(id);
      await db.insert(snapshots).values(
        snapshotInsert(id, {
          caseId: "case-retention",
          connectorId: index % 2 === 0 ? "conn-a" : "conn-b",
          query: `case-query-${index}`,
          createdAt: new Date(baseMs + index * 1_000),
        }),
      );
    }

    // Null-case patrol group: (tenant, connectorId, query) is the dimension.
    const patrolIds: string[] = [];
    for (let index = 0; index < 13; index += 1) {
      const id = `patrol-snap-${String(index).padStart(2, "0")}`;
      patrolIds.push(id);
      await db.insert(snapshots).values(
        snapshotInsert(id, {
          connectorId: "conn-patrol",
          query: "patrol query",
          createdAt: new Date(baseMs + index * 1_000),
        }),
      );
    }

    // A small unrelated null-case group must be left alone.
    await db.insert(snapshots).values([
      snapshotInsert("other-snap-0", {
        connectorId: "conn-other",
        query: "other query",
        createdAt: new Date(baseMs),
      }),
      snapshotInsert("other-snap-1", {
        connectorId: "conn-other",
        query: "other query",
        createdAt: new Date(baseMs + 1_000),
      }),
    ]);

    const first = await runSnapshotRetention(db);
    expect(first).toEqual({ deleted: 6 });

    const caseRows = await db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.tenantId, tenant),
          eq(snapshots.caseId, "case-retention"),
        ),
      );
    expect(caseRows).toHaveLength(SNAPSHOT_KEEP);
    const keptCaseIds = new Set(caseRows.map((row) => row.id));
    for (const deletedId of caseIds.slice(0, 3)) {
      expect(keptCaseIds.has(deletedId)).toBe(false);
    }
    expect(keptCaseIds.has(caseIds[12])).toBe(true);

    const patrolRows = await db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.tenantId, tenant),
          eq(snapshots.connectorId, "conn-patrol"),
          eq(snapshots.query, "patrol query"),
        ),
      );
    expect(patrolRows).toHaveLength(SNAPSHOT_KEEP);
    const keptPatrolIds = new Set(patrolRows.map((row) => row.id));
    for (const deletedId of patrolIds.slice(0, 3)) {
      expect(keptPatrolIds.has(deletedId)).toBe(false);
    }

    expect(
      await db
        .select()
        .from(snapshots)
        .where(eq(snapshots.connectorId, "conn-other")),
    ).toHaveLength(2);

    // Idempotent: a second run has nothing left to delete.
    expect(await runSnapshotRetention(db)).toEqual({ deleted: 0 });
  });

  it("list paginates, filters, and is tenant scoped", async () => {
    const actor = makeActor(tenantA);
    const baseMs = Date.UTC(2026, 0, 2, 0, 0, 0);
    const rows: Array<typeof snapshots.$inferInsert> = [];
    for (let index = 0; index < 51; index += 1) {
      rows.push(
        snapshotInsert(`list-snap-${String(index).padStart(2, "0")}`, {
          connectorId: "conn-list",
          query: "list query",
          createdAt: new Date(baseMs + index * 1_000),
        }),
      );
    }
    rows.push(
      snapshotInsert("foreign-snap", {
        tenantId: tenantB,
        connectorId: "conn-list",
        query: "list query",
        createdAt: new Date(baseMs + 100_000),
      }),
    );
    await insertSnapshots(rows);

    const page1 = (await run(actor, "snapshot.list", {
      connectorId: "conn-list",
    })) as SnapshotListOutput;
    expect(page1.rows).toHaveLength(50);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.rows.some((row) => row.id === "foreign-snap")).toBe(false);

    const page2 = (await run(actor, "snapshot.list", {
      connectorId: "conn-list",
      cursor: page1.nextCursor,
    })) as SnapshotListOutput;
    expect(page2.rows).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();

    const ids = new Set(
      [...page1.rows, ...page2.rows].map((row) => row.id),
    );
    expect(ids.size).toBe(51);
    expect(ids.has("foreign-snap")).toBe(false);

    const viewer = makeActor(tenantA, "viewer");
    const listed = (await run(viewer, "snapshot.list", {
      connectorId: "conn-list",
    })) as SnapshotListOutput;
    expect(listed.rows).toHaveLength(50);

    const own = (await run(viewer, "snapshot.get", {
      id: "list-snap-50",
    })) as SnapshotDto;
    expect(own).toMatchObject({ id: "list-snap-50", query: "list query" });

    await expect(
      run(actor, "snapshot.get", { id: "foreign-snap" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(viewer, "snapshot.capture", {
        connectorId: "conn-list",
        query: "list query",
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("scheduled handler runs retention for the known cron and ignores unknown crons", async () => {
    const baseMs = Date.UTC(2026, 0, 3, 0, 0, 0);
    const rows: Array<typeof snapshots.$inferInsert> = [];
    for (let index = 0; index < SNAPSHOT_KEEP + 1; index += 1) {
      rows.push(
        snapshotInsert(`cron-snap-${String(index).padStart(2, "0")}`, {
          connectorId: "conn-cron",
          query: "cron query",
          createdAt: new Date(baseMs + index * 1_000),
        }),
      );
    }
    await insertSnapshots(rows);

    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    } as unknown as ExecutionContext;

    handleScheduled(
      { cron: "unknown cron" } as ScheduledController,
      testEnv,
      ctx,
    );
    expect(pending).toHaveLength(0);

    handleScheduled(
      { cron: "23 * * * *" } as ScheduledController,
      testEnv,
      ctx,
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const remaining = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.connectorId, "conn-cron"));
    expect(remaining).toHaveLength(SNAPSHOT_KEEP);
  });
});
