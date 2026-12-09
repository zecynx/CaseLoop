# Case Variant Tags Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add TrafficLab-compatible variant tags to cases, expose them through create/webhook/list, and add `case.statsByVariant` with status/severity breakdowns and open-only counts.

**Architecture:** One additive migration adds nullable `variant_id` / `variant_key` to `cases`. The existing `case.create` core path persists them, dedupe writes variant details into `evidence`, `case.list` filters them, and a new read action aggregates by variant in two grouped queries. The API remains additive; `/api` stays frozen and `/v1` stays equivalent.

**Tech Stack:** TypeScript, Drizzle ORM, SQLite/D1, Hono, zod, Vitest, pnpm workspace.

**Spec:** `docs/superpowers/specs/2026-12-09-case-variant-tags-design.md`

## Global Constraints

- Node.js >= 22; pnpm 10.30.3; Drizzle + SQLite (Node) and D1 (Worker).
- `/api` paths, error envelopes, existing action names/inputs/outputs stay unchanged; `/v1` stays equivalent.
- `packages/core/src` must not contain `@cloudflare/`, `c.env.`, `drizzle-orm/d1`, `db.batch(`, or `.run(sql`; `unixepoch()` only in `src/db/schema.ts`.
- `packages/{api-client,cli,mcp}/src` must not import core/worker/web/Cloudflare.
- `queue_jobs` is unchanged; the only new migration is the additive case variant migration.
- Action count goes from 53 to 54; the new action's input must remain representable by `z.toJSONSchema` for MCP generation.
- v1 is API-first: no Web UI, no CLI command, no `case.export` variant columns.
- Writing `variantKey` requires `variantId`; `case.list` may filter by `variantKey` alone and documents cross-experiment behavior.
- Stats count a case under its creation-time variant; later variant reports are evidence only.
- TrafficLab must send a tenant-global, experiment-qualified `variantId`; CaseLoop does not add an experiment dimension.
- Stats use `openOnly` / `statuses` / `byStatus`; date semantics match `case.export` (`from` inclusive, `to` inclusive, date-only `to` covers the whole UTC day).

## Review Focus

- **Bare key reused across experiments:** two variants with the same `variantKey` and different `variantId` must remain separate stats rows; key-only list must return both and be documented as cross-experiment. Tested in Task 3 and Task 4.
- **Dedupe of an untagged case with a variant:** the case stays untagged, the evidence records the incoming variant, and stats count it under `untagged`. Tested in Task 2 and Task 4.
- **Date-only `to` boundary:** `to: "YYYY-MM-DD"` must include the whole UTC day in stats. Tested in Task 4.
- **`openOnly` + `statuses` AND semantics:** `closed` is excluded even if selected, and `byStatus` / `total` stay consistent. Tested in Task 4.
- **Tenant isolation and `variantIds` filter:** foreign tenant rows never appear; a `variantIds` filter makes `untagged` zero. Tested in Task 4.

---

### Task 1: Schema, migration, and create/read variant tags

**Files:**
- Modify: `packages/core/src/db/schema.ts`
- Create: generated `packages/core/drizzle/0007_*.sql`, `packages/core/drizzle/meta/0007_snapshot.json`; modify `packages/core/drizzle/meta/_journal.json`
- Modify: `packages/core/src/domain/case-machine.ts`
- Modify: `packages/core/src/actions/case.ts`
- Test: `packages/worker/test/case-variants.test.ts` (new)
- Test: `packages/server/test/db.test.ts`

**Interfaces:**
- `CaseDto` gains `variantId: string | null` and `variantKey: string | null`.
- `createInput` gains optional `variantId` / `variantKey` (1–200 chars after trim).
- `CreateCaseCoreInput` gains the same optional fields; `createCaseCore` persists them.
- `createInput` rejects `variantKey` without `variantId` as `400 invalid_params`.

- [ ] **Step 1: Write the failing worker tests**

Create `packages/worker/test/case-variants.test.ts` using the harness from `packages/worker/test/cases.test.ts` (imports, `makeActor`, `run`, `createCase`, `getCase`, `listCases`, `beforeAll` migration application, `beforeEach` deletes). Add:

```ts
it("creates and reads variant tags; absent fields are null; key-only is invalid", async () => {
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
```

- [ ] **Step 2: Run the worker test to verify it fails**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts`
Expected: FAIL — the DTO has no `variantId`, and key-only is accepted.

- [ ] **Step 3: Write the failing SQLite migration assertion**

In `packages/server/test/db.test.ts`, add:

```ts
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
  raw.close();
});
```

Run: `pnpm --filter @caseloop/server exec vitest run test/db.test.ts`
Expected: FAIL — columns missing.

- [ ] **Step 4: Add schema columns and generate the migration**

In `packages/core/src/db/schema.ts`, add to `cases`:

```ts
variantId: text("variant_id"),
variantKey: text("variant_key"),
```

Add indexes:

```ts
index("cases_tenant_variant_idx").on(t.tenantId, t.variantId),
index("cases_tenant_variant_key_idx").on(t.tenantId, t.variantKey),
```

Run: `pnpm --filter @caseloop/core db:generate`
Expected: a `0007_*.sql` migration adding two columns and two indexes, a `0007_snapshot.json`, and an updated `_journal.json`. Inspect the generated SQL: it must contain only the two nullable columns and two indexes, no table rebuild or unrelated drift. Do not hand-edit generated SQL.

- [ ] **Step 5: Add DTO fields and serialization**

In `packages/core/src/domain/case-machine.ts`, add to `CaseDto`:

```ts
variantId: string | null;
variantKey: string | null;
```

In `serializeCase`, set them from `row.variantId` / `row.variantKey`.

- [ ] **Step 6: Add create input, validation, and persistence**

In `packages/core/src/actions/case.ts`:

```ts
const createInput = z.object({
  query: z.string().trim().min(1).max(500),
  title: z.string().optional(),
  description: z.string().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  source: z.enum(CASE_SOURCES).default("manual"),
  variantId: z.string().trim().min(1).max(200).optional(),
  variantKey: z.string().trim().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  if (value.variantKey !== undefined && value.variantId === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["variantKey"],
      message: "variantKey requires variantId",
    });
  }
});
```

Add the two fields to `CreateCaseCoreInput`. In `createCaseCore`:

- add `variant_id, variant_key` to the raw `INSERT INTO cases` column list and `SELECT` values;
- add `variantId` / `variantKey` to the fallback `db.insert(cases).values(...)`.

Use `input.variantId ?? null` and `input.variantKey ?? null`. The cross-field refinement is enforced at runtime; `z.toJSONSchema` may omit it, which is acceptable because the action still rejects key-only input. Do not move this rule into an unrepresentable schema construct.

- [ ] **Step 7: Run the focused tests to verify they pass**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts`
Expected: PASS.

Run: `pnpm --filter @caseloop/server exec vitest run test/db.test.ts`
Expected: PASS.

- [ ] **Step 8: Run typechecks and commit**

Run: `pnpm --filter @caseloop/core exec tsc --noEmit && pnpm --filter worker exec tsc --noEmit`

```bash
git add packages/core/src/db/schema.ts packages/core/drizzle packages/core/src/domain/case-machine.ts packages/core/src/actions/case.ts packages/worker/test/case-variants.test.ts packages/server/test/db.test.ts
git commit -m "feat: add case variant tags"
```

---

### Task 2: Dedupe evidence and webhook passthrough

**Files:**
- Modify: `packages/core/src/actions/case.ts`
- Modify: `packages/core/src/routes/webhooks.ts`
- Test: `packages/worker/test/case-variants.test.ts`
- Test: `packages/worker/test/webhooks.test.ts`

**Interfaces:**
- Dedupe evidence payload becomes `{ deduped: true, query, variantId?, variantKey? }`; absent variant fields are omitted.
- `reportInput` accepts the same optional `variantId` / `variantKey`; webhook response shape is unchanged.
- The existing case's `variantId` / `variantKey` are never modified by dedupe.

- [ ] **Step 1: Write the failing dedupe tests**

In `packages/worker/test/case-variants.test.ts`, add:

```ts
it("dedupe records the later variant in evidence without changing the case variant", async () => {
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
  const first = await createCase(actor, { query: "legacy dedupe" });
  await createCase(actor, { query: "legacy dedupe" });
  const detail = await getCase(actor, first.id);
  expect(
    detail.events?.find((event) => event.kind === "evidence")?.payload,
  ).toEqual({ deduped: true, query: "legacy dedupe" });
});
```

- [ ] **Step 2: Write the failing webhook tests**

In `packages/worker/test/webhooks.test.ts`, add to `describe("webhook report")`:

```ts
it("persists variant tags and records them on dedupe", async () => {
  const cookie = await registerAdmin();
  const created = await createToken(cookie, "webhook-variant");

  const first = await report(
    {
      query: "webhook variant",
      variantId: "exp-1:B",
      variantKey: "B",
    },
    bearer(created.token),
  );
  expect(first.status).toBe(201);
  const firstBody = (await first.json()) as { caseId: string };
  const [row] = await db.select().from(cases).where(eq(cases.id, firstBody.caseId));
  expect(row).toMatchObject({ variantId: "exp-1:B", variantKey: "B" });

  const second = await report(
    { query: "webhook variant", variantId: "exp-2:B", variantKey: "B" },
    bearer(created.token),
  );
  expect(second.status).toBe(201);
  expect(await second.json()).toMatchObject({
    caseId: firstBody.caseId,
    deduped: true,
  });

  const detail = await dispatchAction(
    { db, services: actionServices(testEnv), passwords: passwordHasher },
    { type: "user", userId: "webhook-user", tenantId: row!.tenantId, role: "tenant_admin", authMethod: "session", scopes: ["*"] },
    "case.get",
    { id: firstBody.caseId },
  );
  expect(
    (detail as { events: Array<{ kind: string; payload: unknown }> }).events.find(
      (event) => event.kind === "evidence",
    )?.payload,
  ).toMatchObject({ variantId: "exp-2:B", variantKey: "B" });
});

it("rejects key-only variant tags", async () => {
  const cookie = await registerAdmin();
  const created = await createToken(cookie, "webhook-key-only");
  const response = await report(
    { query: "key only webhook", variantKey: "B" },
    bearer(created.token),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "invalid_params" });
});
```

Reuse the file's existing imports/helpers; add `dispatchAction`, `actionServices`, `passwordHasher`, and `testEnv` imports if missing.

- [ ] **Step 3: Run the focused tests to verify they fail**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts test/webhooks.test.ts`
Expected: FAIL — evidence payload lacks variant; webhook ignores variant fields.

- [ ] **Step 4: Implement the dedupe payload and webhook passthrough**

In `createCaseCore`'s dedupe branch, build the payload as:

```ts
payload: JSON.stringify({
  deduped: true,
  query: input.query,
  ...(input.variantId === undefined ? {} : { variantId: input.variantId }),
  ...(input.variantKey === undefined ? {} : { variantKey: input.variantKey }),
}),
```

In `packages/core/src/routes/webhooks.ts`, add the same optional fields to `reportInput` and keep the existing `{ ...parsed.data, source: "webhook" }` pass-through. Update the comment that says the webhook mirrors `case.create` inputs.

- [ ] **Step 5: Run the focused tests to verify they pass**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts test/webhooks.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/actions/case.ts packages/core/src/routes/webhooks.ts packages/worker/test/case-variants.test.ts packages/worker/test/webhooks.test.ts
git commit -m "feat: record case variants on dedupe and webhook"
```

---

### Task 3: `case.list` variant filters

**Files:**
- Modify: `packages/core/src/actions/case.ts`
- Test: `packages/worker/test/case-variants.test.ts`

**Interfaces:**
- `listInput` gains optional `variantId` / `variantKey` (1–200 chars after trim).
- Same-level conditions are ANDed; cursor behavior is unchanged.
- Key-only `variantKey` filtering is allowed and intentionally cross-experiment.

- [ ] **Step 1: Write the failing filter tests**

In `packages/worker/test/case-variants.test.ts`, add:

```ts
it("filters by variant id, key, both, and allows key-only cross-experiment search", async () => {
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts`
Expected: FAIL — filters are ignored (key-only returns all four cases).

- [ ] **Step 3: Add the input fields and conditions**

In `listInput`:

```ts
variantId: z.string().trim().min(1).max(200).optional(),
variantKey: z.string().trim().min(1).max(200).optional(),
```

In the `case.list` handler, push:

```ts
if (input.variantId !== undefined) {
  conditions.push(eq(cases.variantId, input.variantId));
}
if (input.variantKey !== undefined) {
  conditions.push(eq(cases.variantKey, input.variantKey));
}
```

Keep the existing cursor and ordering code unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter worker exec vitest run test/case-variants.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/actions/case.ts packages/worker/test/case-variants.test.ts
git commit -m "feat: filter cases by variant"
```

---

### Task 4: `case.statsByVariant` and action catalog

**Files:**
- Modify: `packages/core/src/actions/case-reporting.ts`
- Modify: `packages/core/src/actions/index.ts`
- Test: `packages/worker/test/case-reporting.test.ts`
- Modify: `packages/core/test/app-actions.test.ts`
- Modify: `packages/worker/test/versioned-api.test.ts`
- Modify: `packages/worker/test/actions-meta.test.ts`
- Modify: `packages/mcp/test/server.test.ts`

**Interfaces:**
- New action `case.statsByVariant`, permission `caseReadPermission`, `trustDefault: "auto"`, audit entity `case`.
- Input: `{ from?, to?, variantIds?, statuses?, openOnly?, severity? }`.
- Output: `{ variants: VariantStatsRow[], untagged: { total, byStatus, bySeverity } }`.
- `VariantStatsRow`: `{ variantId, variantKey, total, byStatus, bySeverity }`.
- Action catalog becomes 54; MCP tool is `cl_case_statsByVariant`.

- [ ] **Step 1: Write the failing stats tests**

In `packages/worker/test/case-reporting.test.ts`, add a local `runStats` helper and tests. Extend the existing `seedCase` helper to accept optional `variantId`, `variantKey`, and `createdAt`, and change its `status` parameter to `CaseStatus` so `fixing` is accepted; pass the optional fields through to `db.insert(cases).values(...)`. Start the test with `await db.delete(cases);`. Seed:

```ts
const base = new Date("2026-12-01T00:00:00.000Z");
await db.insert(cases).values([
  { ...seedCase("a1", tenantId, "new", "high", "manual"), variantId: "exp-1:A", variantKey: "A", createdAt: new Date("2026-12-01T00:00:00Z") },
  { ...seedCase("a2", tenantId, "closed", "low", "manual"), variantId: "exp-1:A", variantKey: "A", createdAt: new Date("2026-12-02T00:00:00Z") },
  { ...seedCase("b1", tenantId, "triaged", "medium", "webhook"), variantId: "exp-1:B", variantKey: "B", createdAt: new Date("2026-12-03T00:00:00Z") },
  { ...seedCase("b2", tenantId, "new", "critical", "manual"), variantId: "exp-2:B", variantKey: "B", createdAt: new Date("2026-12-04T00:00:00Z") },
  { ...seedCase("u1", tenantId, "fixing", "high", "patrol"), variantId: null, variantKey: null, createdAt: new Date("2026-12-05T00:00:00Z") },
  { ...seedCase("foreign", "tenant-b", "new", "high", "manual"), variantId: "exp-1:A", variantKey: "A", createdAt: base },
]);
```

Add assertions:

```ts
const runStats = (input: unknown) =>
  dispatchAction(
    { db, services: {}, passwords: passwordHasher },
    memberActor,
    "case.statsByVariant",
    input,
  );

const stats = (await runStats({})) as CaseStatsByVariantOutput;
expect(stats.variants.map((row) => [row.variantId, row.variantKey, row.total])).toEqual([
  ["exp-1:A", "A", 2],
  ["exp-1:B", "B", 1],
  ["exp-2:B", "B", 1],
]);
expect(stats.variants[0]).toMatchObject({
  byStatus: { new: 1, closed: 1, triaged: 0 },
  bySeverity: { low: 1, medium: 0, high: 1, critical: 0 },
});
expect(stats.untagged).toMatchObject({
  total: 1,
  byStatus: { fixing: 1 },
  bySeverity: { high: 1, low: 0, medium: 0, critical: 0 },
});

const filtered = await runStats({ variantIds: ["exp-1:A"] });
expect(filtered.variants).toHaveLength(1);
expect(filtered.untagged.total).toBe(0);

const open = await runStats({ openOnly: true });
expect(open.variants.find((row) => row.variantId === "exp-1:A")?.total).toBe(1);
expect(open.variants.find((row) => row.variantId === "exp-1:A")?.byStatus.closed).toBe(0);

const closed = await runStats({ statuses: ["closed"] });
expect(closed.variants.map((row) => [row.variantId, row.total])).toEqual([
  ["exp-1:A", 1],
]);
expect(closed.untagged.total).toBe(0);

const both = await runStats({
  openOnly: true,
  statuses: ["new", "closed"],
});
expect(both.variants.find((row) => row.variantId === "exp-1:A")?.total).toBe(1);
expect(both.variants.find((row) => row.variantId === "exp-1:A")?.byStatus.closed).toBe(0);

const high = await runStats({ severity: "high" });
expect(high.variants.find((row) => row.variantId === "exp-1:A")?.total).toBe(1);
expect(high.untagged.total).toBe(1);

const dateOnly = await runStats({
  from: "2026-12-02",
  to: "2026-12-02",
});
expect(dateOnly.variants.map((row) => [row.variantId, row.total])).toEqual([
  ["exp-1:A", 1],
]);

const isoWindow = await runStats({
  from: "2026-12-02T00:00:00.000Z",
  to: "2026-12-03T00:00:00.000Z",
});
expect(isoWindow.variants.map((row) => [row.variantId, row.total])).toEqual([
  ["exp-1:A", 1],
  ["exp-1:B", 1],
]);

await expect(runStats({ from: "nope" })).rejects.toMatchObject({
  status: 400,
  code: "invalid_params",
});
await expect(
  runStats({ from: "2026-12-05", to: "2026-12-01" }),
).rejects.toMatchObject({ status: 400, code: "invalid_params" });

const empty = await runStats({ variantIds: ["missing"] });
expect(empty).toEqual({
  variants: [],
  untagged: {
    total: 0,
    byStatus: { new: 0, triaged: 0, attributed: 0, fixing: 0, pending_regression: 0, closed: 0, reopened: 0 },
    bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
  },
});
```

Add a viewer-role assertion using `makeActor` or the file's existing actor helper; confirm the viewer gets the same totals. Add a token-scope assertion using an actor `{ ...memberActor, type: "token", authMethod: "token", scopes: ["case.*"] }`: it should succeed, while the same actor with `scopes: ["case.list"]` must reject with `403 token_scope_denied`.

- [ ] **Step 2: Run the stats tests to verify they fail**

Run: `pnpm --filter worker exec vitest run test/case-reporting.test.ts`
Expected: FAIL — `unknown_action` for `case.statsByVariant`.

- [ ] **Step 3: Write the failing catalog tests**

In `packages/core/test/app-actions.test.ts`: change the test name and count from 53 to 54. In `packages/worker/test/versioned-api.test.ts`: change 53 to 54. In `packages/worker/test/actions-meta.test.ts`, add:

```ts
const stats = actions.find((action) => action.name === "case.statsByVariant");
expect(stats?.inputJsonSchema.properties).toMatchObject({
  statuses: { type: "array" },
  openOnly: { type: "boolean" },
});
expect(stats?.permission).toEqual({
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
});
```

In `packages/mcp/test/server.test.ts`, add `action("case.statsByVariant", "Case stats by variant.")` to the catalog and change the tool count from 53 to 54; assert `cl_case_statsByVariant` is present.

Run: `pnpm --filter @caseloop/core exec vitest run test/app-actions.test.ts`
Expected: FAIL — action missing / count 53.

Run: `pnpm --filter worker exec vitest run test/versioned-api.test.ts test/actions-meta.test.ts`
Expected: FAIL — action missing / count 53.

Run: `pnpm --filter @caseloop/mcp test`
Expected: FAIL — catalog count/name.

- [ ] **Step 4: Implement the action**

In `packages/core/src/actions/case-reporting.ts`, add:

```ts
const statsByVariantInput = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  variantIds: z.array(z.string().trim().min(1).max(200)).min(1).max(200).optional(),
  statuses: z.array(z.enum(CASE_STATUSES)).min(1).max(7).optional(),
  openOnly: z.boolean().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
});

export interface VariantStatusCounts {
  new: number;
  triaged: number;
  attributed: number;
  fixing: number;
  pending_regression: number;
  closed: number;
  reopened: number;
}

export interface VariantSeverityCounts {
  low: number;
  medium: number;
  high: number;
  critical: number;
}

export interface VariantStatsRow {
  variantId: string;
  variantKey: string | null;
  total: number;
  byStatus: VariantStatusCounts;
  bySeverity: VariantSeverityCounts;
}

export interface CaseStatsByVariantOutput {
  variants: VariantStatsRow[];
  untagged: {
    total: number;
    byStatus: VariantStatusCounts;
    bySeverity: VariantSeverityCounts;
  };
}
```

Add `inArray`, `isNull`, `isNotNull`, and `ne` to the existing `drizzle-orm` import. Implement the handler:

- Build `conditions` starting with `eq(cases.tenantId, ctx.actor.tenantId)`.
- Parse `from` / `to` exactly like `case.export`; share `isDateOnly` / `nextUtcDay`; reject invalid or inverted ranges with `new ActionError(400, "invalid_params")`.
- Add `gte` / `lte` / `lt` for the date window.
- Add `inArray(cases.status, input.statuses)` when `statuses` is set.
- Add `openOnly ? ne(cases.status, "closed") : undefined`.
- Add `eq(cases.severity, input.severity)` when set.
- For the tagged query, add `isNotNull(cases.variantId)`, plus `inArray(cases.variantId, input.variantIds)` when set. Select `variantId`, `variantKey`, `status`, `severity`, `sql<number>\`count(*)\``; group by `variantId`, `variantKey`, `status`, `severity`.
- For the untagged query, use `isNull(cases.variantId)` and group by `status`, `severity`. If `variantIds` is set, skip the query and return zeroed untagged counts.
- Assemble rows in JS with `emptyCounts(CASE_STATUSES)` and `emptyCounts(CASE_SEVERITIES)`; increment `total` per row; set the key `variantId` and `variantKey`.
- Sort `variants` by `variantId`, then `variantKey` (NULL first) in JS.
- Return `{ variants, untagged }`.

Use the action definition:

```ts
export const caseStatsByVariantAction = defineAction<
  z.infer<typeof statsByVariantInput>,
  CaseStatsByVariantOutput
>({
  name: "case.statsByVariant",
  description: "Summarize cases by variant, status and severity.",
  input: statsByVariantInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "case" },
  handler: async (ctx, input) => { /* implementation */ },
});
```

Register it in `packages/core/src/actions/index.ts` next to `caseSummaryAction` / `caseExportAction`.

- [ ] **Step 5: Run the focused tests to verify they pass**

Run: `pnpm --filter worker exec vitest run test/case-reporting.test.ts test/versioned-api.test.ts test/actions-meta.test.ts`
Expected: PASS.

Run: `pnpm --filter @caseloop/core exec vitest run test/app-actions.test.ts`
Expected: PASS.

Run: `pnpm --filter @caseloop/mcp test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/actions/case-reporting.ts packages/core/src/actions/index.ts packages/worker/test/case-reporting.test.ts packages/core/test/app-actions.test.ts packages/worker/test/versioned-api.test.ts packages/worker/test/actions-meta.test.ts packages/mcp/test/server.test.ts
git commit -m "feat: add case stats by variant"
```

---

### Task 5: api-client types and helper

**Files:**
- Modify: `packages/api-client/src/types.ts`
- Modify: `packages/api-client/src/transport.ts`
- Test: `packages/api-client/test/resources.test.ts`

**Interfaces:**
- `CaseDto` gains `variantId` / `variantKey`.
- `CaseListInput` gains `variantId` / `variantKey`.
- `CaseCreateInput` gains `variantId` / `variantKey`.
- New `CaseStatsByVariantInput`, `CaseStatsByVariantOutput`, `VariantStatsRow`, `VariantStatusCounts`, `VariantSeverityCounts`.
- `client.case.statsByVariant(input)` posts to `case.statsByVariant`.

- [ ] **Step 1: Write the failing api-client test**

In `packages/api-client/test/resources.test.ts`, add a fake response for `/actions/case.statsByVariant` and call:

```ts
await client.case.statsByVariant({ openOnly: true, statuses: ["new"] });
```

Place the call before `client.meta()` and update the test's exact `calls` array to include this entry in the same order. Assert the recorded call:

```ts
{
  url: "https://cl.example.com/v1/actions/case.statsByVariant",
  method: "POST",
  body: JSON.stringify({ openOnly: true, statuses: ["new"] }),
}
```

Run: `pnpm --filter @caseloop/api-client exec vitest run test/resources.test.ts`
Expected: FAIL — `client.case.statsByVariant` is not a function.

- [ ] **Step 2: Add types and helper**

In `types.ts`, add the fields and interfaces from the spec. In `transport.ts`, add:

```ts
statsByVariant: (input = {}) => request("case.statsByVariant", input),
```

to the `case` helper object.

- [ ] **Step 3: Run the test and build**

Run: `pnpm --filter @caseloop/api-client test`
Expected: PASS.

Run: `pnpm --filter @caseloop/api-client build`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/api-client/src/types.ts packages/api-client/src/transport.ts packages/api-client/test/resources.test.ts
git commit -m "feat: expose case variant stats in api-client"
```

---

### Task 6: README and backlog documentation

**Files:**
- Modify: `README.md`
- Modify: `docs/backlog.md`
- Verify: `docs/superpowers/specs/2026-12-09-case-variant-tags-design.md` already says Approved

**Interfaces:**
- README current action count is 54; historical "A2.0 = 53" statements remain.
- README documents `variantId` / `variantKey`, `case.list` filters, `case.statsByVariant` input/output, and `openOnly` / `statuses` / `byStatus`.
- Backlog items 1–4 are checked; a completion note names the date and commits.

- [ ] **Step 1: Update README**

- In the current progress paragraph, add variant tags + `case.statsByVariant`; change the current action total from 53 to 54.
- In the Case section, document:
  - `case.create` and `POST /api/webhooks/report` accept optional `variantId` / `variantKey`; `variantKey` requires `variantId` on writes.
  - `case.list` accepts optional `variantId` / `variantKey`; key-only is cross-experiment.
  - `case.statsByVariant` request/response example with `openOnly`, `statuses`, and `byStatus`.
  - Dedupe semantics: case keeps its creation variant; later variants are evidence only.
  - TrafficLab contract: `variantId` must be tenant-global/experiment-qualified.
- Add `case.statsByVariant` to the action table; update the current count to 54. Change the table intro from "A2.0 结束时... 共 53 个" to a current-table intro that says 54 now and 53 at A2.0.
- Add `cl_case_statsByVariant` to the MCP tool section; keep the historical "A2.0 共 53" statement and state the current total is 54.
- In the acceptance checklist, append "variant tags 后为 54" without changing historical milestone counts.

- [ ] **Step 2: Update backlog**

In `docs/backlog.md`, check items 1–4 in the TrafficLab section. Add a completion note:

```md
**完成记录（2026-12-09）**：variant 列、create/webhook 透传、`case.list` 过滤、`case.statsByVariant` 与测试已在 `case-variant-tags` 分支落地；TrafficLab 侧移除 `caseloop_pending_variant_tag` 的验收仍由 TrafficLab 仓库完成。
```

If a commit hash is available from the feature commits, include it instead of the branch name.

- [ ] **Step 3: Confirm the design is approved**

Confirm the design doc header says `状态：Approved（2026-12-09）`; no edit is expected.

- [ ] **Step 4: Run a docs sanity check**

Run: `grep -RInE "动作总数|53|54|statsByVariant|variantId" README.md docs/backlog.md | head -60`
Expected: current totals are 54; historical A2.0 53 references remain intentional.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/backlog.md
git commit -m "docs: document case variant tags"
```

---

### Task 7: Node walkthrough and full verification

**Files:**
- Create: `docs/2026-12-09-case-variant-tags-walkthrough.md`

**Interfaces:**
- The walkthrough records the exact migration, HTTP, webhook, list-filter, and stats commands/results against a real Node server.
- Full verification passes.

- [ ] **Step 1: Build and start the Node server**

Run:

```bash
pnpm --filter @caseloop/server build
TMP=$(mktemp -d)
mkdir -p "$TMP/static"
printf '<!doctype html>variant walkthrough' > "$TMP/static/index.html"
STATIC_DIR="$TMP/static" \
MIGRATIONS_DIR="$PWD/packages/core/drizzle" \
DATABASE_PATH="$TMP/caseloop.db" \
CREDENTIAL_KEY="$(node -e 'process.stdout.write("ab".repeat(32))')" \
COOKIE_SECURE=false PORT=3110 \
node packages/server/dist/index.js >"$TMP/server.log" 2>&1 &
```

Wait for `curl -fsS http://127.0.0.1:3110/api/health` to return `{"ok":true}`.

- [ ] **Step 2: Register and create a webhook token**

Use the same register/token pattern as `docs/2026-12-08-a2.1-walkthrough.md` §3:

```bash
curl -c "$TMP/cookies" -X POST http://127.0.0.1:3110/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"name":"Variant Smoke","email":"variant@example.com","password":"12345678"}'

curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/token.create \
  -H 'content-type: application/json' \
  -d '{"name":"variant-webhook","scopes":["case.*"]}'
```

Record the returned token as redacted and keep the real value in a shell variable for the webhook step.

- [ ] **Step 3: Exercise create, dedupe, list filters, and stats**

Capture the first create's `id` as `$CASE_ID`, then run and record:

```bash
# Create variant A
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.create \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 延迟","variantId":"exp-1:A","variantKey":"A"}'

# Dedupe the same query under variant B
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.create \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 延迟","variantId":"exp-1:B","variantKey":"B"}'

# Create a distinct exp-2:B case for key-only cross-experiment search
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.create \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 音质","variantId":"exp-2:B","variantKey":"B"}'

# Show the deduped case timeline (capture the first case id from the first response)
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.get \
  -H 'content-type: application/json' -d "{\"id\":\"$CASE_ID\"}"

# List by variant id and by key
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.list \
  -H 'content-type: application/json' -d '{"variantId":"exp-1:A"}'
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.list \
  -H 'content-type: application/json' -d '{"variantKey":"B"}'

# Stats: all, open-only, closed-only
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.statsByVariant \
  -H 'content-type: application/json' -d '{}'
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.statsByVariant \
  -H 'content-type: application/json' -d '{"openOnly":true}'
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/v1/actions/case.statsByVariant \
  -H 'content-type: application/json' -d '{"statuses":["closed"]}'

# Same stats through the frozen /api alias
curl -b "$TMP/cookies" -X POST http://127.0.0.1:3110/api/actions/case.statsByVariant \
  -H 'content-type: application/json' -d '{}'
```

Expected: the second create returns the same `id` with `deduped: true`; the case keeps `exp-1:A`; stats show `exp-1:A` total 1 and `exp-2:B` total 1 with `untagged` total 0; key-only list returns the `exp-2:B` case but not the deduped `exp-1:A` case; `/api` and `/v1` stats outputs are identical.

- [ ] **Step 4: Exercise the webhook**

```bash
curl -X POST http://127.0.0.1:3110/api/webhooks/report \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 通话","variantId":"exp-3:B","variantKey":"B"}'
```

Expected: `201` with a new `caseId`; the case row has `source=webhook` and `variantId=exp-3:B`.

- [ ] **Step 5: Write the walkthrough doc**

Create `docs/2026-12-09-case-variant-tags-walkthrough.md` with:
- environment and migration command/output;
- exact commands/results for create, dedupe, list, stats, webhook;
- evidence that `/api` and `/v1` return the same stats result;
- cleanup commands (kill server, remove `$TMP`).

- [ ] **Step 6: Run full verification**

Run each and record the result:

```bash
pnpm -r test
pnpm --filter @caseloop/core exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm --filter @caseloop/server exec tsc --noEmit
pnpm --filter @caseloop/api-client build
pnpm --filter @caseloop/cli build
pnpm --filter @caseloop/mcp build
pnpm --filter web build
pnpm --filter @caseloop/core check:boundary
pnpm check:client-boundary
```

Expected: all pass. If the only failure is the known worker `EnvironmentTeardownError` noise, confirm the exit code is 0 and note it as pre-existing.

- [ ] **Step 7: Commit**

```bash
git add docs/2026-12-09-case-variant-tags-walkthrough.md
git commit -m "docs: add case variant tags walkthrough"
```

---

## Execution Handoff

Before Task 1, commit the approved design and this plan:

```bash
git add docs/superpowers/specs/2026-12-09-case-variant-tags-design.md docs/superpowers/plans/2026-12-09-case-variant-tags.md
git commit -m "docs: add case variant tags design and plan"
```

Then execute the tasks in order. Tasks 1–3 share `packages/worker/test/case-variants.test.ts`; do not reorder them. Task 4 depends on Task 1–2 for the data model and dedupe semantics. Task 5 is independent of Task 4's implementation but uses its action name. Task 6 depends on the final action/API shape; Task 7 depends on all code tasks.
