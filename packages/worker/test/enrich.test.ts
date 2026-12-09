/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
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
import {
  processEnrichMessage,
  type EnrichMessageBody,
} from "@caseloop/core/enrich/consumer";
import type { Env } from "../src/env";

// Valid test-only key material; never asserted in a response or error.
const HEX_KEY = "0123456789abcdef".repeat(4);
const SECRET = "enrichment-secret";
const tenantId = "tenant-enrich";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
// The test runtime has no production secret; inject a test-only credential key.
const agentEnv: Env = { ...testEnv, CREDENTIAL_KEY: HEX_KEY };

interface ConnectorDto {
  id: string;
}

function makeActor(tenant = tenantId): Actor {
  return {
    type: "user",
    userId: "user-enrich",
    tenantId: tenant,
    role: "tenant_admin",
    authMethod: "session",
    scopes: ["*"],
  };
}

function baseEnv(
  extra: Partial<Env> = {},
): { CREDENTIAL_KEY: string } & Partial<Env> {
  return { CREDENTIAL_KEY: HEX_KEY, ...extra };
}

function run(
  actor: Actor,
  name: string,
  input: unknown,
  actionEnv: { CREDENTIAL_KEY: string } & Partial<Env> = baseEnv(),
): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(actionEnv), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

function processMessage(
  fetchFn: typeof fetch,
  body: EnrichMessageBody,
): Promise<void> {
  return processEnrichMessage(
    { db, services: actionServices(agentEnv), fetchFn },
    body,
  );
}

async function createConnector(
  actor: Actor,
  authValue = SECRET,
): Promise<ConnectorDto> {
  return (await run(actor, "connector.create", {
    name: "Enrichment search",
    type: "generic",
    endpoint: "https://search.example.com",
    authConfig: { type: "header", name: "X-API-Key", value: authValue },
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

async function createCase(
  actor: Actor,
  query: string,
  actionEnv?: { CREDENTIAL_KEY: string } & Partial<Env>,
): Promise<CaseDto> {
  return (await run(actor, "case.create", { query }, actionEnv)) as CaseDto;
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

interface EvidencePayload {
  type: string;
  snapshotId?: string;
  itemCount?: number;
  code?: string;
  message?: string;
}

async function evidenceEvents(caseId: string) {
  const events = await db
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseId))
    .orderBy(asc(caseEvents.createdAt));
  return events
    .filter((event) => event.kind === "evidence")
    .map((event) => ({
      event,
      payload: JSON.parse(event.payload ?? "{}") as EvidencePayload,
    }));
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(snapshots);
  await db.delete(caseEvents);
  await db.delete(cases);
  await db.delete(searchConnectors);
});

describe("enrichment consumer", () => {
  it("creates enrichment snapshot + event for a fresh case", async () => {
    const actor = makeActor();
    const connector = await createConnector(actor);
    const created = await createCase(actor, "wireless earbuds");

    const fetchFn = stubFetch(() =>
      jsonResponse({
        items: [
          { id: "a", title: "A" },
          { id: "b", title: "B" },
        ],
      }),
    );

    await processMessage(fetchFn, {
      caseId: created.id,
      tenantId,
    });

    const [snapshot] = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.caseId, created.id));
    expect(snapshot).toMatchObject({
      tenantId,
      caseId: created.id,
      connectorId: connector.id,
      query: "wireless earbuds",
      trigger: "enrichment",
      truncated: false,
    });

    const evidence = await evidenceEvents(created.id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.event).toMatchObject({
      actorType: "system",
      actorId: null,
    });
    expect(evidence[0]?.payload).toMatchObject({
      type: "enrichment",
      snapshotId: snapshot?.id,
      itemCount: 2,
    });

    // The shared capture core still writes its own snapshot timeline event.
    const snapshotEvents = await db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.caseId, created.id));
    expect(
      snapshotEvents.filter((event) => event.kind === "snapshot"),
    ).toHaveLength(1);
  });

  it("redelivery is idempotent: no second snapshot/event", async () => {
    const actor = makeActor();
    await createConnector(actor);
    const created = await createCase(actor, "idempotent query");

    let fetches = 0;
    const fetchFn = stubFetch(() => {
      fetches += 1;
      return jsonResponse({ items: [{ id: "a", title: "A" }] });
    });

    const body: EnrichMessageBody = { caseId: created.id, tenantId };
    await processMessage(fetchFn, body);
    await processMessage(fetchFn, body);

    expect(fetches).toBe(1);
    expect(
      await db
        .select()
        .from(snapshots)
        .where(eq(snapshots.caseId, created.id)),
    ).toHaveLength(1);
    expect(await evidenceEvents(created.id)).toHaveLength(1);
  });

  it("no connector → failed event written, no throw (ack)", async () => {
    const actor = makeActor();
    const created = await createCase(actor, "no connector query");

    const fetchFn = stubFetch(() => {
      throw new Error("fetch must not be called without a connector");
    });

    await expect(
      processMessage(fetchFn, {
        caseId: created.id,
        tenantId,
      }),
    ).resolves.toBeUndefined();

    const evidence = await evidenceEvents(created.id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.payload).toMatchObject({
      type: "enrichment_failed",
      code: "no_connector",
    });

    // The case stays queryable and no snapshot was written.
    expect(
      await db.select().from(cases).where(eq(cases.id, created.id)),
    ).toHaveLength(1);
    expect(await db.select().from(snapshots)).toHaveLength(0);
  });

  it("fetch failure → failed event with redacted credentials", async () => {
    const actor = makeActor();
    await createConnector(actor, SECRET);
    const created = await createCase(actor, "failing fetch query");

    const fetchFn = stubFetch(() => {
      throw new Error(`upstream exploded with ${SECRET}`);
    });

    await expect(
      processMessage(fetchFn, {
        caseId: created.id,
        tenantId,
      }),
    ).resolves.toBeUndefined();

    const evidence = await evidenceEvents(created.id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.payload).toMatchObject({
      type: "enrichment_failed",
      code: "fetch_failed",
    });
    expect(evidence[0]?.payload.message).toContain("[redacted]");
    expect(evidence[0]?.payload.message).not.toContain(SECRET);
    expect(await db.select().from(snapshots)).toHaveLength(0);
  });

  it("case.create enqueues enrich message (fake CASE_ENRICH binding)", async () => {
    const sent: EnrichMessageBody[] = [];
    const fakeQueue = {
      send: async (body: EnrichMessageBody) => {
        sent.push(body);
      },
    } as unknown as NonNullable<Env["CASE_ENRICH"]>;
    const actionEnv = baseEnv({ CASE_ENRICH: fakeQueue });

    const actor = makeActor();
    const created = await createCase(actor, "queued query", actionEnv);
    expect(sent).toEqual([{ caseId: created.id, tenantId }]);

    // A dedupe hit does not create a case, so it must not enqueue again.
    const deduped = await createCase(actor, "queued query", actionEnv);
    expect(deduped.deduped).toBe(true);
    expect(sent).toHaveLength(1);
  });
});
