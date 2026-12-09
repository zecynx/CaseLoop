/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  type MembershipRole,
} from "@caseloop/core/db/schema";
import type { CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const actorTenant = "tenant-case-variants-a";

interface CaseListDto {
  rows: CaseDto[];
  nextCursor?: string;
}

function makeActor(
  tenantId: string,
  role: MembershipRole = "member",
  userId = "user-1",
): Actor {
  return { type: "user", userId, tenantId, role, authMethod: "session", scopes: ["*"] };
}

function run(actor: Actor, name: string, input: unknown): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(testEnv), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

async function createCase(
  actor: Actor,
  input: Record<string, unknown>,
): Promise<CaseDto> {
  return (await run(actor, "case.create", input)) as CaseDto;
}

async function getCase(actor: Actor, id: string): Promise<CaseDto> {
  return (await run(actor, "case.get", { id })) as CaseDto;
}

async function listCases(
  actor: Actor,
  input: Record<string, unknown>,
): Promise<CaseListDto> {
  return (await run(actor, "case.list", input)) as CaseListDto;
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(caseEvents);
  await db.delete(cases);
});

describe("case variant tags", () => {
  it("creates and reads variant tags; absent fields are null; key-only is invalid", async () => {
    const actor = makeActor(actorTenant);

    const created = await createCase(actor, {
      query: "variant read",
      variantId: "exp-1:B",
      variantKey: "B",
    });
    expect(created).toMatchObject({ variantId: "exp-1:B", variantKey: "B" });

    const got = await getCase(actor, created.id);
    expect(got).toMatchObject({ variantId: "exp-1:B", variantKey: "B" });

    const listed = await listCases(actor, {});
    expect(listed.rows[0]).toMatchObject({ variantId: "exp-1:B", variantKey: "B" });

    const plain = await createCase(actor, { query: "plain" });
    expect(plain).toMatchObject({ variantId: null, variantKey: null });

    await expect(
      createCase(actor, { query: "key only", variantKey: "B" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("dedupe records the later variant in evidence without changing the case variant", async () => {
    const actor = makeActor(actorTenant);

    const first = await createCase(actor, {
      query: "dedupe variant",
      variantId: "exp-1:A",
      variantKey: "A",
    });
    const second = await createCase(actor, {
      query: "dedupe variant",
      variantId: "exp-1:B",
      variantKey: "B",
    });
    expect(second).toMatchObject({
      id: first.id,
      deduped: true,
      variantId: "exp-1:A",
      variantKey: "A",
    });

    const detail = await getCase(actor, first.id);
    const evidence = detail.events?.find((event) => event.kind === "evidence");
    expect(evidence?.payload).toEqual({
      deduped: true,
      query: "dedupe variant",
      variantId: "exp-1:B",
      variantKey: "B",
    });
  });

  it("dedupe of an untagged case keeps it untagged and records the variant", async () => {
    const actor = makeActor(actorTenant);

    const first = await createCase(actor, { query: "untagged dedupe" });
    const second = await createCase(actor, {
      query: "untagged dedupe",
      variantId: "exp-1:B",
      variantKey: "B",
    });
    expect(second).toMatchObject({
      id: first.id,
      deduped: true,
      variantId: null,
      variantKey: null,
    });
    const detail = await getCase(actor, first.id);
    expect(
      detail.events?.find((event) => event.kind === "evidence")?.payload,
    ).toEqual({
      deduped: true,
      query: "untagged dedupe",
      variantId: "exp-1:B",
      variantKey: "B",
    });
  });

  it("dedupe without a variant keeps the legacy evidence payload", async () => {
    const actor = makeActor(actorTenant);

    const first = await createCase(actor, { query: "legacy dedupe" });
    await createCase(actor, { query: "legacy dedupe" });
    const detail = await getCase(actor, first.id);
    expect(
      detail.events?.find((event) => event.kind === "evidence")?.payload,
    ).toEqual({ deduped: true, query: "legacy dedupe" });
  });

  it("filters by variant id, key, both, and allows key-only cross-experiment search", async () => {
    const actor = makeActor(actorTenant);

    const a = await createCase(actor, {
      query: "filter a",
      variantId: "exp-1:A",
      variantKey: "A",
    });
    const b1 = await createCase(actor, {
      query: "filter b1",
      variantId: "exp-1:B",
      variantKey: "B",
    });
    const b2 = await createCase(actor, {
      query: "filter b2",
      variantId: "exp-2:B",
      variantKey: "B",
    });
    const plain = await createCase(actor, { query: "filter plain" });

    const byId = await listCases(actor, { variantId: "exp-1:A" });
    expect(byId.rows.map((row) => row.id)).toEqual([a.id]);

    const byKey = await listCases(actor, { variantKey: "B" });
    expect(byKey.rows.map((row) => row.id).sort()).toEqual([b1.id, b2.id].sort());

    const byBoth = await listCases(actor, {
      variantId: "exp-1:B",
      variantKey: "B",
    });
    expect(byBoth.rows.map((row) => row.id)).toEqual([b1.id]);

    const all = await listCases(actor, {});
    expect(all.rows).toHaveLength(4);
    expect(all.rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([a.id, b1.id, b2.id, plain.id]),
    );
  });

  it("keeps cursor pagination working with a variant filter", async () => {
    const actor = makeActor(actorTenant);

    for (let index = 0; index < 51; index += 1) {
      await createCase(actor, {
        query: `paged variant ${index}`,
        variantId: "exp-page:A",
        variantKey: "A",
      });
    }
    const first = await listCases(actor, { variantId: "exp-page:A" });
    expect(first.rows).toHaveLength(50);
    expect(first.nextCursor).toBeDefined();
    const second = await listCases(actor, {
      variantId: "exp-page:A",
      cursor: first.nextCursor,
    });
    expect(second.rows).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
  });
});
