# CaseLoop Cloudflare Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a public, interactive CaseLoop demo on Cloudflare Workers at `https://caseloop.wangzixin1113.workers.dev` with a landing page, two demo accounts, seeded data, live demo search/LLM fixtures, a write guard, and daily reset.

**Architecture:** All demo logic lives in `packages/core/src/demo/` behind `DEMO_MODE`; the Worker only injects config and runs the reset cron. Seed data uses fixed IDs, preserves identity rows, and wipes/reinserts business tables idempotently. Demo-only `/api/demo/*` endpoints provide deterministic search and OpenAI-compatible LLM responses, so patrol/capture/attribution/regression work without external services. The web app gets a public landing at `/` and moves the dashboard to `/dashboard`.

**Tech Stack:** TypeScript, Hono, Drizzle/SQLite (D1 + better-sqlite3), Vue 3 + Pinia + vue-i18n, Cloudflare Workers/D1/KV/Queues/AI, Vitest + `@cloudflare/vitest-pool-workers`, pnpm monorepo.

**Spec:** `docs/superpowers/specs/2026-12-09-demo-on-cloudflare-design.md`

## Global Constraints

- `DEMO_MODE` is only set in `[env.demo]`; default `wrangler deploy`, Node/Docker, `/api` alias, action contracts, and existing tests must not change behavior.
- Demo mode uses PBKDF2-SHA256/1,000 iterations via `selectPasswordHasher`; real deployments keep Argon2id.
- Demo data is fictional and uses fixed IDs (`demo-*`); reset preserves `tenants`/`users`/`memberships` and only wipes business rows.
- Seed batches use `db.unitOfWork` with at most 50 statements per batch; D1 must complete the seed without parameter-limit errors.
- Reset cron is `47 3 * * *` UTC; the worker name is `caseloop`; the public URL is `https://caseloop.wangzixin1113.workers.dev`.
- Landing copy is Chinese-first and uses existing tokens/components; no new UI library.
- Every task ends with a green targeted test and a commit.

## Review Focus

- **DEMO_MODE unset:** `/api/demo/*` returns 404, the action guard is inert, and no seed/cron runs. Tested in Tasks 2, 6, 8, 9, 10.
- **Reset while a visitor is logged in:** `/api/auth/me` and actions keep working because identity rows are preserved; stale queue messages for deleted business rows ack instead of writing dirty data. Tested in Task 6.
- **Workers Free CPU:** demo-account login hashes/verifies with PBKDF2 and succeeds under workerd; Argon2 is never selected in demo mode. Tested in Tasks 1 and 10.
- **Route boundary:** `/` is public, `/dashboard` requires auth, and login/setup redirects land on `/dashboard`. Tested in Task 12.
- **D1 seed limits:** the full seed runs twice on D1 with identical row counts and no batch/parameter errors. Tested in Tasks 5 and 10.
- **Fixture endpoints malformed input:** missing `q`, bad JSON, or non-demo calls return 400/404 without crashing and never call external services. Tested in Task 8.

---

## File Structure

New core files:

| File | Responsibility |
| --- | --- |
| `packages/core/src/auth/password-hasher.ts` | PBKDF2 demo hasher + demo/strong selector |
| `packages/core/src/demo/gate.ts` | `DEMO_RESET_CRON`, `isDemoMode` |
| `packages/core/src/demo/constants.ts` | Fixed IDs, accounts, guarded actions |
| `packages/core/src/demo/fixtures.ts` | Product/query catalog, `demoSearch` |
| `packages/core/src/demo/llm-fixture.ts` | Deterministic OpenAI-compatible content |
| `packages/core/src/demo/seed-base.ts` | Identity/config seed |
| `packages/core/src/demo/seed-cases.ts` | 12 cases, events, attributions, snapshots, regression runs |
| `packages/core/src/demo/seed-patrol.ts` | Patrol tasks/runs/hits, audit logs |
| `packages/core/src/demo/seed.ts` | `wipeDemoTenant`, `seedDemoData` |
| `packages/core/src/routes/demo.ts` | status/search/LLM/reset endpoints |

New tests: `packages/core/test/demo-*.test.ts`, `packages/worker/test/demo*.test.ts`, `packages/worker/test/services.test.ts`, `packages/web/src/**/demo*.test.ts`, `packages/web/src/landing-cta.test.ts`.

New web files: `packages/web/src/stores/demo.ts`, `packages/web/src/landing-cta.ts`, `packages/web/src/pages/LandingPage.vue`.

Modified: `packages/core/src/runtime/{services,app}.ts`, `packages/core/src/routes/actions.ts`, `packages/core/src/index.ts`, `packages/worker/src/{env,index}.ts`, `packages/worker/src/adapters/cloudflare/services.ts`, `packages/worker/wrangler.toml`, `packages/worker/package.json`, `packages/worker/scripts/deploy-demo.sh` (new), `packages/web/src/{router.ts,layouts/AppLayout.vue,pages/LoginPage.vue,pages/SetupPage.vue,pages/ForbiddenPage.vue,locales/zh-CN.ts}`, admin pages for button hiding, `README.md`.

---

### Task 1: Demo password hasher + runtime config

**Files:**
- Create: `packages/core/src/auth/password-hasher.ts`
- Modify: `packages/core/src/runtime/services.ts` (`CoreConfig`)
- Modify: `packages/core/src/index.ts` (exports)
- Modify: `packages/worker/src/env.ts`
- Modify: `packages/worker/src/adapters/cloudflare/services.ts`
- Test: `packages/core/test/demo-password-hasher.test.ts`
- Test: `packages/worker/test/services.test.ts`

**Interfaces:**
- Produces:
  - `DEMO_PBKDF2_ITERATIONS = 1000`
  - `createDemoPasswordHasher(options?: { legacyVerify?: (hash: string, password: string) => Promise<boolean> }): PasswordHasher`
  - `selectPasswordHasher(demoMode: boolean, strong: PasswordHasher): PasswordHasher`
  - `CoreConfig` fields `demoMode?: boolean`, `demoResetToken?: string`, `demoBaseUrl?: string`
  - Worker `Env` fields `DEMO_MODE?: string`, `DEMO_RESET_TOKEN?: string`, `DEMO_BASE_URL?: string`

- [ ] **Step 1: Write the failing core hasher tests**

```ts
// packages/core/test/demo-password-hasher.test.ts
import { describe, expect, it, vi } from "vitest";
import {
  createDemoPasswordHasher,
  selectPasswordHasher,
} from "../src/auth/password-hasher";

const demo = createDemoPasswordHasher();

describe("demo password hasher", () => {
  it("round-trips demo2026 with PBKDF2-SHA256/1000", async () => {
    const hash = await demo.hash("demo2026");
    expect(hash).toMatch(/^pbkdf2-sha256\$1000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    await expect(demo.verify(hash, "demo2026")).resolves.toBe(true);
    await expect(demo.verify(hash, "wrong")).resolves.toBe(false);
  });

  it("fails closed on malformed and over-range hashes", async () => {
    await expect(demo.verify("pbkdf2-sha256$1001$zz$zz", "x")).resolves.toBe(false);
    await expect(
      demo.verify(`pbkdf2-sha256$10001$${"11".repeat(16)}$${"11".repeat(32)}`, "x"),
    ).resolves.toBe(false);
  });

  it("delegates only argon2-prefixed hashes to the legacy verifier", async () => {
    const legacyVerify = vi.fn(async () => true);
    const hasher = createDemoPasswordHasher({ legacyVerify });
    await expect(hasher.verify("$argon2id$v=19$...", "pw")).resolves.toBe(true);
    expect(legacyVerify).toHaveBeenCalledOnce();
    await expect(hasher.verify("plain", "pw")).resolves.toBe(false);
  });
});

it("selects the strong hasher only when demo mode is off", () => {
  const strong = { hash: vi.fn(), verify: vi.fn() };
  expect(selectPasswordHasher(false, strong)).toBe(strong);
  expect(selectPasswordHasher(true, strong)).not.toBe(strong);
});
```

- [ ] **Step 2: Run it and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-password-hasher.test.ts`
Expected: FAIL — cannot resolve `../src/auth/password-hasher`.

- [ ] **Step 3: Implement the hasher and config fields**

Port QJ's `packages/core/src/auth/password-hasher.ts`: `crypto.subtle.importKey`/`deriveBits` PBKDF2-SHA256, 16-byte salt, 256-bit key, hex encoding, format `pbkdf2-sha256$<iterations>$<salt>$<hash>`, max 10,000 iterations, constant-time compare, legacy fallback only for `$argon2` hashes. Add the three optional `CoreConfig` fields and export the hasher functions from `packages/core/src/index.ts`.

- [ ] **Step 4: Run the core tests**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-password-hasher.test.ts`
Expected: 4 PASS.

- [ ] **Step 5: Write the failing worker service test**

```ts
// packages/worker/test/services.test.ts
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildServices } from "../src/adapters/cloudflare/services";
import type { Env } from "../src/env";

const KEY = "11".repeat(32);

describe("buildServices demo config", () => {
  it("selects PBKDF2 only when DEMO_MODE=true", async () => {
    const demo = buildServices({ ...env, DEMO_MODE: "true", CREDENTIAL_KEY: KEY } as Env);
    expect(demo.config.demoMode).toBe(true);
    expect(await demo.passwords.hash("pw")).toMatch(/^pbkdf2-sha256\$/);

    const normal = buildServices({ ...env, CREDENTIAL_KEY: KEY } as Env);
    expect(normal.config.demoMode).toBe(false);
    expect(await normal.passwords.hash("pw")).toMatch(/^\$argon2/);
  });
});
```

- [ ] **Step 6: Run it and verify failure**

Run: `pnpm --filter worker exec vitest run test/services.test.ts`
Expected: FAIL — `config.demoMode` is undefined / hash starts `$argon2` in demo mode.

- [ ] **Step 7: Wire the worker env and services**

Add the three `Env` fields with comments. In `buildServices`, compute `const demoMode = env.DEMO_MODE === "true"`, use `selectPasswordHasher(demoMode, passwordHasher)`, and inject `demoMode`, `demoResetToken: env.DEMO_RESET_TOKEN`, `demoBaseUrl: env.DEMO_BASE_URL` into `config`.

- [ ] **Step 8: Run the worker test and typecheck**

Run: `pnpm --filter worker exec vitest run test/services.test.ts`
Expected: 1 PASS.
Run: `pnpm --filter worker exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 9: Commit**

```bash
git add packages/core/src/auth/password-hasher.ts packages/core/src/runtime/services.ts packages/core/src/index.ts packages/worker/src/env.ts packages/worker/src/adapters/cloudflare/services.ts packages/core/test/demo-password-hasher.test.ts packages/worker/test/services.test.ts
git commit -m "feat(core): add demo password hasher and runtime config"
```

---

### Task 2: Demo gate + public status endpoint

**Files:**
- Create: `packages/core/src/demo/gate.ts`
- Create: `packages/core/src/routes/demo.ts`
- Modify: `packages/core/src/runtime/app.ts`
- Test: `packages/core/test/demo-status.test.ts`

**Interfaces:**
- Consumes: `CoreConfig.demoMode` from Task 1.
- Produces: `DEMO_RESET_CRON = "47 3 * * *"`, `isDemoMode(config: CoreConfig): boolean`, `demoRoutes: Hono<AppEnv>`.

- [ ] **Step 1: Write the failing status tests**

```ts
// packages/core/test/demo-status.test.ts
import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function services(demo: boolean): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: { get: async () => null, put: async () => {}, delete: async () => {} },
    passwords: { hash: async (p) => `h:${p}`, verify: async () => true },
    config: { demoMode: demo },
    queues: {},
  };
}

describe("GET /api/demo/status", () => {
  it("returns demo:false when DEMO_MODE is unset", async () => {
    const app = createApp(() => services(false));
    const res = await app.request("/api/demo/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ demo: false });
  });

  it("returns the reset cron in demo mode under /api and /v1", async () => {
    const app = createApp(() => services(true));
    for (const path of ["/api/demo/status", "/v1/demo/status"]) {
      const res = await app.request(path);
      expect(await res.json()).toEqual({ demo: true, resetCron: "47 3 * * *" });
    }
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-status.test.ts`
Expected: FAIL — 404 `not_found`.

- [ ] **Step 3: Implement gate, route, and mount**

`gate.ts` exports `DEMO_RESET_CRON` and `isDemoMode`. `routes/demo.ts` creates `demoRoutes` with `GET /status` returning `{ demo: false }` or `{ demo: true, resetCron }`. Mount `api.route("/demo", demoRoutes)` in `packages/core/src/runtime/app.ts` next to auth/webhooks, outside auth. Export `DEMO_RESET_CRON` and `isDemoMode` from `packages/core/src/index.ts`.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-status.test.ts`
Expected: 2 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/demo/gate.ts packages/core/src/routes/demo.ts packages/core/src/runtime/app.ts packages/core/test/demo-status.test.ts
git commit -m "feat(core): add demo mode gate and status endpoint"
```

---

### Task 3: Demo constants + base seed

**Files:**
- Create: `packages/core/src/demo/constants.ts`
- Create: `packages/core/src/demo/fixtures.ts`
- Create: `packages/core/src/demo/seed-base.ts`
- Test: `packages/core/test/demo-seed-base.test.ts`

**Interfaces:**
- Consumes: `createDemoPasswordHasher` (Task 1), `loadCredentialKey`/`encryptCredential`/`decryptCredential` from `../security/credentials`, `CONNECTOR_PRESETS` from `../connector/presets`.
- Produces:
  - `DemoSeedDeps { passwords: PasswordHasher; credentialKey: string; baseUrl: string }`
  - `seedDemoBase(db: Database, deps: DemoSeedDeps): Promise<void>`
  - IDs/accounts in `constants.ts`: `DEMO_TENANT_ID`, `DEMO_ADMIN_USER_ID`, `DEMO_MEMBER_USER_ID`, `DEMO_FAKE_USER_IDS`, `DEMO_ACCOUNT_IDS`, `DEMO_ADMIN_EMAIL`, `DEMO_MEMBER_EMAIL`, `DEMO_PASSWORD`, `DEMO_CONNECTOR_ID`, `DEMO_LLM_PROVIDER_IDS`, `DEMO_PATROL_QUERY_IDS`, `DEMO_PATROL_TASK_CORE_ID`, `DEMO_GUARDED_ACTIONS`
  - `fixtures.ts` exports the 8 patrol queries and the product/query catalog used by later tasks.

- [ ] **Step 1: Write the failing base seed test**

```ts
// packages/core/test/demo-seed-base.test.ts
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import {
  DEMO_ADMIN_EMAIL, DEMO_ADMIN_USER_ID, DEMO_MEMBER_EMAIL,
  DEMO_MEMBER_USER_ID, DEMO_PASSWORD, DEMO_TENANT_ID,
} from "../src/demo/constants";
import { seedDemoBase } from "../src/demo/seed-base";
import {
  llmProviders, memberships, patrolQueries, playbooks,
  searchConnectors, setupState, tenants, users,
} from "../src/db/schema";
import { decryptCredential, loadCredentialKey } from "../src/security/credentials";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

describe("seedDemoBase", () => {
  it("is idempotent and seeds identity + demo config", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoBase(db, deps);

    expect(await db.select().from(tenants)).toHaveLength(1);
    expect(await db.select().from(users)).toHaveLength(5);
    expect(await db.select().from(memberships)).toHaveLength(5);
    expect(await db.select().from(setupState)).toHaveLength(1);
    expect(await db.select().from(searchConnectors)).toHaveLength(1);
    expect(await db.select().from(llmProviders)).toHaveLength(4);
    expect(await db.select().from(playbooks)).toHaveLength(1);
    expect(await db.select().from(patrolQueries)).toHaveLength(8);

    const [admin] = await db.select().from(users).where(eq(users.id, DEMO_ADMIN_USER_ID));
    expect(admin.email).toBe(DEMO_ADMIN_EMAIL);
    expect(await deps.passwords.verify(admin.passwordHash, DEMO_PASSWORD)).toBe(true);
    const [member] = await db.select().from(users).where(eq(users.id, DEMO_MEMBER_USER_ID));
    expect(member.email).toBe(DEMO_MEMBER_EMAIL);
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, DEMO_TENANT_ID));
    expect(tenant.name).toContain("星云商城");

    const key = await loadCredentialKey({ CREDENTIAL_KEY: deps.credentialKey });
    const [connector] = await db.select().from(searchConnectors);
    const auth = JSON.parse(await decryptCredential(key!, connector.authConfig));
    expect(auth).toEqual({ type: "none", name: "", value: "" });
    expect(connector.endpoint).toBe("https://demo.example.com/api/demo/search");
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed-base.test.ts`
Expected: FAIL — cannot resolve `../src/demo/constants`.

- [ ] **Step 3: Implement constants, fixtures, and `seedDemoBase`**

- `constants.ts`: fixed IDs and accounts from the spec §5.2; five users; `DEMO_ACCOUNT_IDS` is a `ReadonlySet` of the two loginable IDs.
- `fixtures.ts`: the 8 patrol queries across `核心词`/`长尾词`/`品牌词`, including `零结果测试词` and `儿童保温杯`; export `DEMO_PATROL_QUERIES`.
- `seed-base.ts`: upsert tenant/users/members (never delete identity rows); insert `setup_state` with `onConflictDoNothing`; delete/reinsert playbook, connector, four LLM providers (`patrol`/`attribution`/`description`/`regression`, `openai_compat`, base URL `${baseUrl}/api/demo/llm/v1`, model `caseloop-demo`), and 8 patrol queries. Encrypt connector auth with `deps.credentialKey`. Use chunked `db.unitOfWork` statements (≤50 per batch).

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed-base.test.ts`
Expected: 1 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/demo/constants.ts packages/core/src/demo/fixtures.ts packages/core/src/demo/seed-base.ts packages/core/test/demo-seed-base.test.ts
git commit -m "feat(core): seed demo identity and configuration"
```

---

### Task 4: Demo cases, timeline, attributions, snapshots, regression runs

**Files:**
- Create: `packages/core/src/demo/seed-cases.ts`
- Modify: `packages/core/src/demo/fixtures.ts` (case fixtures)
- Test: `packages/core/test/demo-seed-cases.test.ts`

**Interfaces:**
- Consumes: `seedDemoBase` and constants from Task 3.
- Produces: `seedDemoCases(db: Database, deps: DemoSeedDeps): Promise<void>`; fixed IDs `demo-case-01` … `demo-case-12`, `demo-attr-*`, `demo-snap-*`, `demo-reg-*`.

- [ ] **Step 1: Write the failing case seed test**

```ts
// packages/core/test/demo-seed-cases.test.ts
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { seedDemoBase } from "../src/demo/seed-base";
import { seedDemoCases } from "../src/demo/seed-cases";
import { attributions, caseEvents, cases, regressionRuns, snapshots } from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

const STATUSES = ["new", "triaged", "attributed", "fixing", "pending_regression", "closed", "reopened"];
const SOURCES = ["manual", "webhook", "patrol"];
const SEVERITIES = ["low", "medium", "high", "critical"];

describe("seedDemoCases", () => {
  it("seeds 12 cases with consistent timeline and attribution refs", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoCases(db, deps);
    await seedDemoCases(db, deps);

    const rows = await db.select().from(cases);
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(STATUSES));
    expect(new Set(rows.map((r) => r.source))).toEqual(new Set(SOURCES));
    expect(new Set(rows.map((r) => r.severity))).toEqual(new Set(SEVERITIES));
    expect(rows.filter((r) => r.variantId !== null)).toHaveLength(2);

    const events = await db.select().from(caseEvents);
    for (const row of rows) {
      expect(events.filter((e) => e.caseId === row.id).length).toBeGreaterThanOrEqual(3);
    }

    const attrs = await db.select().from(attributions);
    expect(attrs.filter((a) => a.status === "confirmed")).toHaveLength(8);
    expect(attrs.filter((a) => a.status === "proposed")).toHaveLength(2);
    expect(attrs.filter((a) => a.status === "rejected")).toHaveLength(1);

    for (const row of rows) {
      if (row.currentAttributionId === null) continue;
      const [attr] = await db.select().from(attributions).where(eq(attributions.id, row.currentAttributionId));
      expect(attr.caseId).toBe(row.id);
      expect(attr.status).toBe("confirmed");
    }

    expect((await db.select().from(snapshots)).length).toBeGreaterThanOrEqual(20);
    expect(await db.select().from(regressionRuns)).toHaveLength(5);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed-cases.test.ts`
Expected: FAIL — cannot resolve `../src/demo/seed-cases`.

- [ ] **Step 3: Implement `seedDemoCases`**

Use the 12-case table in the spec §6.4 exactly (IDs `demo-case-01`..`demo-case-12`). Delete/reinsert case-scoped tables for the demo tenant on each call so the seed is idempotent. Write:
- 3–6 `case_events` per case, with a transition chain matching the current status and `actorType` by source (`manual`/`webhook`/`patrol`).
- 11 attributions: 8 confirmed (for every case beyond `triaged`), 2 proposed (#3/#9), 1 rejected (#2 sorting proposal). Set `cases.currentAttributionId` to the confirmed ID.
- ≥20 snapshots (at least one per case; second snapshots for cases with fixes/regressions) with realistic items and `diffSummary` JSON `{ added, removed, rankChanged, total }`.
- 5 regression runs: passed (#1/#5/#6), failed (#7), error (#11); #5 has `qjStatus: "done"` and `qjMetrics: { overall: { ndcg: { "10": 0.82 }, precision: { "10": 0.75 }, mrr: { "10": 0.68 } } }`.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed-cases.test.ts`
Expected: 1 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/demo/seed-cases.ts packages/core/src/demo/fixtures.ts packages/core/test/demo-seed-cases.test.ts
git commit -m "feat(core): seed demo cases, timelines, and regressions"
```

---

### Task 5: Patrol hits, audit logs, wipe + full seed orchestrator

**Files:**
- Create: `packages/core/src/demo/seed-patrol.ts`
- Create: `packages/core/src/demo/seed.ts`
- Test: `packages/core/test/demo-seed.test.ts`

**Interfaces:**
- Consumes: Tasks 3–4.
- Produces:
  - `wipeDemoTenant(db: Database): Promise<void>`
  - `seedDemoData(db: Database, deps: DemoSeedDeps): Promise<void>` = wipe + base + cases + patrol + audit.

- [ ] **Step 1: Write the failing full-seed test**

```ts
// packages/core/test/demo-seed.test.ts
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { seedDemoData } from "../src/demo/seed";
import {
  auditLogs, cases, patrolHits, patrolQueries, patrolRuns, patrolTasks,
} from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

describe("seedDemoData", () => {
  it("seeds patrol/audit and stays identical across two runs", async () => {
    const { db } = createTestDatabase();
    await seedDemoData(db, deps);
    const first = {
      cases: (await db.select().from(cases)).length,
      runs: (await db.select().from(patrolRuns)).length,
      hits: (await db.select().from(patrolHits)).length,
      tasks: (await db.select().from(patrolTasks)).length,
      queries: (await db.select().from(patrolQueries)).length,
      audit: (await db.select().from(auditLogs)).length,
    };
    expect(first).toEqual({ cases: 12, runs: 5, hits: 5, tasks: 2, queries: 8, audit: 10 });

    await seedDemoData(db, deps);
    const second = {
      cases: (await db.select().from(cases)).length,
      runs: (await db.select().from(patrolRuns)).length,
      hits: (await db.select().from(patrolHits)).length,
      tasks: (await db.select().from(patrolTasks)).length,
      queries: (await db.select().from(patrolQueries)).length,
      audit: (await db.select().from(auditLogs)).length,
    };
    expect(second).toEqual(first);

    const tasks = await db.select().from(patrolTasks);
    const core = tasks.find((t) => t.name.includes("核心词"))!;
    expect(core.enabled).toBe(true);
    expect(core.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(tasks.find((t) => t.name.includes("长尾词"))!.enabled).toBe(false);

    const hits = await db.select().from(patrolHits);
    expect(hits.filter((h) => h.caseId !== null)).toHaveLength(4);
    expect(hits.filter((h) => h.caseId === null)).toHaveLength(1);
    expect(hits.filter((h) => h.snapshotId !== null).length).toBeGreaterThanOrEqual(1);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed.test.ts`
Expected: FAIL — cannot resolve `../src/demo/seed`.

- [ ] **Step 3: Implement patrol/audit seed + orchestrator**

- `seed-patrol.ts`: delete/reinsert patrol tables, 2 tasks (core enabled `intervalMinutes: 1440`, `nextRunAt: +24h`, `llmJudge: true`, rules `{ zeroResults: true, resultCountDropPct: 40 }`; long-tail disabled), 5 runs (4 completed, 1 failed), 5 hits (4 linked to `demo-case-01/05/07/10`, 1 null; at least one hit has `snapshotId` + frozen `ruleConfig`), 10 audit logs.
- `seed.ts`: `wipeDemoTenant` deletes only business rows in the spec §6.2 order, then `seedDemoBase` + `seedDemoCases` + `seedDemoPatrol` + `seedDemoAudit`. Never delete `setup_state`/`tenants`/`users`/`memberships`. Export `seedDemoData` and `wipeDemoTenant` from `packages/core/src/index.ts`.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-seed.test.ts`
Expected: 1 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/demo/seed-patrol.ts packages/core/src/demo/seed.ts packages/core/test/demo-seed.test.ts
git commit -m "feat(core): seed demo patrol, audit, and reset orchestrator"
```

---

### Task 6: Reset endpoint + scheduled daily reset

**Files:**
- Modify: `packages/core/src/routes/demo.ts` (add `POST /reset`)
- Modify: `packages/core/src/demo/gate.ts` (export cron already)
- Modify: `packages/worker/src/index.ts` (`handleScheduled`)
- Test: `packages/core/test/demo-reset.test.ts`
- Test: `packages/worker/test/demo-scheduled.test.ts`

**Interfaces:**
- Consumes: `seedDemoData` (Task 5), `isDemoMode`, `DEMO_RESET_CRON`, `CoreConfig.demoResetToken`/`demoBaseUrl`.
- Produces: `POST /api/demo/reset` contract: 404 non-demo, 503 missing token or credential key, 401 wrong bearer, 200 `{ ok: true }`; `handleScheduled` runs seed only for `DEMO_RESET_CRON` in demo mode.

- [ ] **Step 1: Write the failing reset tests**

```ts
// packages/core/test/demo-reset.test.ts
import { describe, expect, it } from "vitest";
import { processAttributionMessage } from "../src/attribution/consumer";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "../src/demo/constants";
import { seedDemoData } from "../src/demo/seed";
import { attributionRuns, cases } from "../src/db/schema";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const KEY = "11".repeat(32);

function services(config: CoreServices["config"]): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: (() => { const m = new Map<string, string>(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; })(),
    passwords: createDemoPasswordHasher(),
    config,
    queues: {},
  };
}

async function login(app: ReturnType<typeof createApp>, email: string) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: DEMO_PASSWORD }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("POST /api/demo/reset", () => {
  it("returns 404 outside demo mode", async () => {
    const app = createApp(() => services({}));
    const res = await app.request("/api/demo/reset", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("fails closed without a credential key", async () => {
    const s = services({ demoMode: true, demoResetToken: "t", demoBaseUrl: "https://demo.example.com" });
    const app = createApp(() => s);
    const res = await app.request("/api/demo/reset", {
      method: "POST",
      headers: { authorization: "Bearer t" },
    });
    expect(res.status).toBe(503);
  });

  it("requires the configured bearer token and reseeds", async () => {
    const s = services({ demoMode: true, demoResetToken: "t", demoBaseUrl: "https://demo.example.com", credentialKey: KEY });
    await seedDemoData(s.db, { passwords: s.passwords, credentialKey: KEY, baseUrl: "https://demo.example.com" });
    const app = createApp(() => s);
    const cookie = await login(app, DEMO_ADMIN_EMAIL);

    expect((await app.request("/api/demo/reset", { method: "POST" })).status).toBe(503);
    expect((await app.request("/api/demo/reset", { method: "POST", headers: { authorization: "Bearer nope" } })).status).toBe(401);
    const ok = await app.request("/api/demo/reset", { method: "POST", headers: { authorization: "Bearer t" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect((await app.request("/api/auth/me", { headers: { cookie } })).status).toBe(200);
    expect(await s.db.select().from(cases)).toHaveLength(12);
  });

  it("acks a queued message whose case was removed by a reset", async () => {
    const { db } = createTestDatabase();
    await expect(
      processAttributionMessage(
        { db, services: {}, fetchFn: fetch },
        { caseId: "demo-case-deleted", tenantId: "demo-tenant" },
      ),
    ).resolves.toBeUndefined();
    expect(await db.select().from(attributionRuns)).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-reset.test.ts`
Expected: FAIL — 404 for the demo reset route.

- [ ] **Step 3: Implement reset route + worker cron**

Route: check `isDemoMode`, `demoResetToken`, bearer; if `credentialKey`/`demoBaseUrl` missing return 503 `demo_seed_not_configured`; otherwise `seedDemoData` with `baseUrl = config.demoBaseUrl ?? new URL(c.req.url).origin`. Worker `handleScheduled`: add a `DEMO_RESET_CRON` case that builds services, checks `isDemoMode`, and `ctx.waitUntil(seedDemoData(...).catch(console.error))`.

- [ ] **Step 4: Write and run the worker scheduled test**

```ts
// packages/worker/test/demo-scheduled.test.ts
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DEMO_RESET_CRON } from "@caseloop/core/demo/gate";
import { cases } from "@caseloop/core/db/schema";
import { createDb } from "../src/adapters/cloudflare/db";
import type { Env } from "../src/env";
import { handleScheduled } from "../src/index";

const KEY = "11".repeat(32);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("demo scheduled reset", () => {
  it("seeds only in demo mode", async () => {
    const demoEnv = { ...env, DEMO_MODE: "true", DEMO_BASE_URL: "https://example.com", CREDENTIAL_KEY: KEY } as Env;
    const pending: Promise<unknown>[] = [];
    await handleScheduled({ cron: DEMO_RESET_CRON } as ScheduledController, demoEnv, {
      waitUntil: (p: Promise<unknown>) => { pending.push(p); },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    await Promise.all(pending);
    const db = createDb(demoEnv);
    expect(await db.select().from(cases)).toHaveLength(12);

    // Second run exercises the same D1 batch limits and idempotent wipe.
    const again: Promise<unknown>[] = [];
    await handleScheduled({ cron: DEMO_RESET_CRON } as ScheduledController, demoEnv, {
      waitUntil: (p: Promise<unknown>) => { again.push(p); },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    await Promise.all(again);
    expect(await db.select().from(cases)).toHaveLength(12);
  });
});
```

Run: `pnpm --filter worker exec vitest run test/demo-scheduled.test.ts`
Expected: 1 PASS.

- [ ] **Step 5: Run core reset test**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-reset.test.ts`
Expected: 3 PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/routes/demo.ts packages/worker/src/index.ts packages/core/test/demo-reset.test.ts packages/worker/test/demo-scheduled.test.ts
git commit -m "feat: add demo reset endpoint and daily cron"
```

---

### Task 7: Deterministic demo search and LLM fixtures

**Files:**
- Modify: `packages/core/src/demo/fixtures.ts` (add `demoSearch`)
- Create: `packages/core/src/demo/llm-fixture.ts`
- Test: `packages/core/test/demo-fixtures.test.ts`

**Interfaces:**
- Produces:
  - `DemoSearchItem { id: string; title: string; category: string; image_url: string | null; price: string }`
  - `demoSearch(query: string, size: number): { data: DemoSearchItem[] }`
  - `demoLlmContent(messages: { role: string; content: string }[]): string` — returns the assistant JSON string.

- [ ] **Step 1: Write the failing fixture tests**

```ts
// packages/core/test/demo-fixtures.test.ts
import { describe, expect, it } from "vitest";
import { demoSearch } from "../src/demo/fixtures";
import { demoLlmContent } from "../src/demo/llm-fixture";

describe("demoSearch", () => {
  it("returns deterministic results, caps size, and supports zero-result", () => {
    expect(demoSearch("无线蓝牙耳机", 5).data).toHaveLength(5);
    expect(demoSearch("无线蓝牙耳机", 99).data.length).toBeLessThanOrEqual(8);
    expect(demoSearch("零结果测试词", 5).data).toEqual([]);
    expect(demoSearch("儿童保温杯", 10).data.length).toBe(4);
  });
});

describe("demoLlmContent", () => {
  it("returns valid attribution JSON", () => {
    const json = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索 badcase 归因助手。只输出 JSON。" },
      { role: "user", content: "```json\n{\"query\":\"无线蓝牙耳机\"}\n```" },
    ]));
    expect(json.category).toBe("召回");
    expect(json.confidence).toBeGreaterThan(0);
    expect(typeof json.hypothesis).toBe("string");
  });

  it("returns patrol scores matching the item count and a regression verdict", () => {
    const scores = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索巡检助手。相关性评分。" },
      { role: "user", content: "```json\n{\"items\":[{},{},{},{}]}\n```" },
    ]));
    expect(scores.scores).toHaveLength(4);

    const verdict = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索 badcase 回归验证助手。" },
      { role: "user", content: "```json\n{\"query\":\"猫粮\"}\n```" },
    ]));
    expect(verdict.passed).toBe(true);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-fixtures.test.ts`
Expected: FAIL — `demoSearch`/`demoLlmContent` not exported.

- [ ] **Step 3: Implement fixtures**

- `demoSearch`: 8-result generic catalog, query-specific overrides for `无线蓝牙耳机`, `女士羊毛大衣`, `儿童保温杯` (4 results), and `零结果测试词` (empty); cap at 20 and slice to `size`.
- `demoLlmContent`: detect system prompts (`巡检助手` + `相关性`, `异常描述`, `badcase 归因助手`, `回归验证助手`); extract the fenced JSON from the last user message with a simple regex; return the fixed JSON strings described in spec §7.2. Fallback `{"ok":true}`.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-fixtures.test.ts`
Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/demo/fixtures.ts packages/core/src/demo/llm-fixture.ts packages/core/test/demo-fixtures.test.ts
git commit -m "feat(core): add deterministic demo search and LLM fixtures"
```

---

### Task 8: Demo search/LLM HTTP endpoints

**Files:**
- Modify: `packages/core/src/routes/demo.ts`
- Test: `packages/core/test/demo-routes.test.ts`

**Interfaces:**
- Consumes: `demoSearch`, `demoLlmContent` (Task 7); `isDemoMode` (Task 2).
- Produces: `GET /api/demo/search`, `POST /api/demo/llm/v1/chat/completions`; both 404 outside demo; invalid input 400 `invalid_params`; `Cache-Control: no-store`.

- [ ] **Step 1: Write the failing route tests**

```ts
// packages/core/test/demo-routes.test.ts
import { describe, expect, it } from "vitest";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

function app(demo: boolean) {
  const services: CoreServices = {
    db: createTestDatabase().db,
    sessions: { get: async () => null, put: async () => {}, delete: async () => {} },
    passwords: { hash: async (p) => `h:${p}`, verify: async () => true },
    config: { demoMode: demo },
    queues: {},
  };
  return createApp(() => services);
}

describe("demo data source routes", () => {
  it("404s outside demo mode", async () => {
    const a = app(false);
    expect((await a.request("/api/demo/search?q=x")).status).toBe(404);
    expect((await a.request("/api/demo/llm/v1/chat/completions", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("serves search and rejects a missing q", async () => {
    const a = app(true);
    const ok = await a.request("/api/demo/search?q=%E6%97%A0%E7%BA%BF%E8%93%9D%E7%89%99%E8%80%B3%E6%9C%BA&size=5");
    expect(ok.status).toBe(200);
    expect((await ok.json() as { data: unknown[] }).data).toHaveLength(5);
    expect(ok.headers.get("cache-control")).toContain("no-store");
    expect((await a.request("/api/demo/search")).status).toBe(400);
  });

  it("serves an OpenAI-compatible completion and rejects bad JSON", async () => {
    const a = app(true);
    const res = await a.request("/api/demo/llm/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "system", content: "badcase 归因助手" }, { role: "user", content: "```json\n{\"query\":\"无线蓝牙耳机\"}\n```" }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { choices: { message: { content: string } }[] };
    expect(JSON.parse(body.choices[0].message.content).category).toBe("召回");
    expect((await a.request("/api/demo/llm/v1/chat/completions", { method: "POST", body: "{" })).status).toBe(400);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-routes.test.ts`
Expected: FAIL — 404 for demo search.

- [ ] **Step 3: Implement the routes**

Add handlers to `demoRoutes`; gate with `isDemoMode`. Set `Cache-Control: no-store`. Search: parse `q` (trim, 1–200) and `size` (default 10, cap 20), return `demoSearch`. LLM: parse JSON, require `messages` array of `{role,content}` strings, return the OpenAI envelope with `choices[0].message.content = demoLlmContent(messages)`.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-routes.test.ts`
Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/routes/demo.ts packages/core/test/demo-routes.test.ts
git commit -m "feat(core): expose demo search and LLM endpoints"
```

---

### Task 9: Demo action write guard

**Files:**
- Modify: `packages/core/src/demo/constants.ts` (`DEMO_GUARDED_ACTIONS`)
- Modify: `packages/core/src/routes/actions.ts`
- Test: `packages/core/test/demo-guard.test.ts`
- Test: `packages/worker/test/demo.test.ts` (guard assertion)

**Interfaces:**
- Produces: demo admin/member calls to any action in `DEMO_GUARDED_ACTIONS` return `403 { error: "demo_guarded" }`; all other actions pass through normally.

- [ ] **Step 1: Write the failing core guard test**

```ts
// packages/core/test/demo-guard.test.ts
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "../src/demo/constants";
import { seedDemoData } from "../src/demo/seed";
import { createApp } from "../src/runtime/app";
import type { CoreServices } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const KEY = "11".repeat(32);

function services(demo: boolean): CoreServices {
  return {
    db: createTestDatabase().db,
    sessions: (() => { const m = new Map<string, string>(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; })(),
    passwords: createDemoPasswordHasher(),
    config: { demoMode: demo, credentialKey: KEY, demoBaseUrl: "https://demo.example.com" },
    queues: {},
  };
}

async function login(a: ReturnType<typeof createApp>) {
  const res = await a.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEMO_ADMIN_EMAIL, password: DEMO_PASSWORD }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("demo write guard", () => {
  it("blocks config actions but keeps the workflow open", async () => {
    const s = services(true);
    await seedDemoData(s.db, { passwords: s.passwords, credentialKey: KEY, baseUrl: "https://demo.example.com" });
    const a = createApp(() => s);
    const cookie = await login(a);
    const headers = { "content-type": "application/json", cookie };

    const blocked = await a.request("/api/actions/member.invite", {
      method: "POST", headers,
      body: JSON.stringify({ email: "x@example.com", role: "viewer" }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "demo_guarded" });

    const allowed = await a.request("/api/actions/case.create", {
      method: "POST", headers,
      body: JSON.stringify({ query: "演示新 case" }),
    });
    expect(allowed.status).toBe(200);
  });

  it("does not block when demo mode is off", async () => {
    const s = services(false);
    const a = createApp(() => s);
    const cookie = await (async () => {
      const reg = await a.request("/api/auth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "A", email: "a@example.com", password: "12345678" }),
      });
      return reg.headers.get("set-cookie")!.split(";")[0]!;
    })();
    const res = await a.request("/api/actions/trust.set", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ action: "case.create", trust: "confirm" }),
    });
    expect(res.status).toBe(200);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-guard.test.ts`
Expected: FAIL — member.invite returns a validation/role error instead of `demo_guarded` (or 200 for trust.set).

- [ ] **Step 3: Implement the guard**

In `actions.ts` after `actor` is resolved, before `dispatchAction`:

```ts
const actionName = c.req.param("name");
if (
  isDemoMode(services(c).config) &&
  actor.userId !== null &&
  DEMO_ACCOUNT_IDS.has(actor.userId) &&
  DEMO_GUARDED_ACTIONS.has(actionName)
) {
  return c.json({ error: "demo_guarded" }, 403);
}
```

Populate `DEMO_GUARDED_ACTIONS` with the list in spec §8.1.

- [ ] **Step 4: Run core guard tests**

Run: `pnpm --filter @caseloop/core exec vitest run test/demo-guard.test.ts`
Expected: 2 PASS.

- [ ] **Step 5: Add the worker guard/login test and run**

```ts
// packages/worker/test/demo.test.ts
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { selectPasswordHasher } from "@caseloop/core/auth/password-hasher";
import { DEMO_ADMIN_EMAIL, DEMO_PASSWORD } from "@caseloop/core/demo/constants";
import { seedDemoData } from "@caseloop/core/demo/seed";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import type { Env } from "../src/env";
import { app } from "../src/index";

const KEY = "11".repeat(32);
const DEMO_ENV = {
  ...env,
  DEMO_MODE: "true",
  DEMO_RESET_TOKEN: "test-token",
  DEMO_BASE_URL: "https://example.com",
  CREDENTIAL_KEY: KEY,
} as Env;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS as unknown as D1Migration[]);
  await seedDemoData(createDb(DEMO_ENV), {
    passwords: selectPasswordHasher(true, passwordHasher),
    credentialKey: KEY,
    baseUrl: "https://example.com",
  });
});

describe("demo worker routes", () => {
  it("logs in with PBKDF2 and guards config actions", async () => {
    const login = await app.request(
      "https://example.com/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: DEMO_ADMIN_EMAIL, password: DEMO_PASSWORD }),
      },
      DEMO_ENV,
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

    const blocked = await app.request(
      "https://example.com/api/actions/member.invite",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ email: "x@example.com", role: "viewer" }),
      },
      DEMO_ENV,
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "demo_guarded" });

    const allowed = await app.request(
      "https://example.com/api/actions/case.create",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ query: "演示新 case" }),
      },
      DEMO_ENV,
    );
    expect(allowed.status).toBe(200);
  });
});
```

Run: `pnpm --filter worker exec vitest run test/demo.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/demo/constants.ts packages/core/src/routes/actions.ts packages/core/test/demo-guard.test.ts packages/worker/test/demo.test.ts
git commit -m "feat(core): guard demo accounts from destructive actions"
```

---

### Task 10: Worker `[env.demo]` and demo deploy script

**Files:**
- Modify: `packages/worker/wrangler.toml`
- Create: `packages/worker/scripts/deploy-demo.sh`
- Modify: `packages/worker/package.json`
- Test: `packages/worker/test/demo.test.ts` (route/status assertions from Task 9)

**Interfaces:**
- Produces: `[env.demo]` with `name = "caseloop"`, `DEMO_MODE`, `DEMO_BASE_URL`, D1/KV/Assets/Queues/AI/triggers; `pnpm --filter worker run deploy:demo`.

- [ ] **Step 1: Create the Cloudflare resources**

```bash
pnpm --filter worker exec wrangler d1 create caseloop-db
pnpm --filter worker exec wrangler kv namespace create caseloop-SESSIONS
pnpm --filter worker exec wrangler queues create case-enrich
pnpm --filter worker exec wrangler queues create case-patrol
pnpm --filter worker exec wrangler queues create case-attribution
pnpm --filter worker exec wrangler queues create case-regression
```

Record the D1 `database_id` and KV `id`.

- [ ] **Step 2: Add the `[env.demo]` block**

Append to `packages/worker/wrangler.toml`: `[env.demo] name = "caseloop"`, `[env.demo.vars] DEMO_MODE = "true"` and `DEMO_BASE_URL = "https://caseloop.wangzixin1113.workers.dev"`, `[[env.demo.d1_databases]]` (binding `DB`, name `caseloop-db`, real id, migrations_dir `../core/drizzle`), `[[env.demo.kv_namespaces]]` (binding `SESSIONS`, real id), `[env.demo.assets]` (same as top-level), four queue producers/consumers (same names), `[env.demo.ai] binding = "AI"`, and `[env.demo.triggers] crons = ["23 * * * *", "*/5 * * * *", "47 3 * * *"]`.

- [ ] **Step 3: Write the deploy script**

```bash
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"
D1_BINDING="${D1_BINDING:-DB}"
BASE_URL="${DEMO_BASE_URL:-https://caseloop.wangzixin1113.workers.dev}"

echo "==> Applying D1 migrations (demo)"
pnpm --filter worker exec wrangler d1 migrations apply "$D1_BINDING" --remote --env demo

echo "==> Building web assets"
pnpm --filter web build

echo "==> Deploying demo worker"
pnpm --filter worker exec wrangler deploy --env demo

if [[ -n "${DEMO_RESET_TOKEN:-}" ]]; then
  echo "==> Reseeding demo data"
  curl -fsS -X POST "$BASE_URL/api/demo/reset" -H "Authorization: Bearer $DEMO_RESET_TOKEN"
  echo
else
  echo "Set DEMO_RESET_TOKEN and run:"
  echo "  curl -X POST $BASE_URL/api/demo/reset -H 'Authorization: Bearer \$DEMO_RESET_TOKEN'"
fi
```

Add `"deploy:demo": "bash scripts/deploy-demo.sh"` to `packages/worker/package.json`.

- [ ] **Step 4: Verify config and script syntax**

Run: `bash -n packages/worker/scripts/deploy-demo.sh`
Expected: no output.
Run: `pnpm --filter worker exec wrangler deploy --dry-run --env demo`
Expected: exit 0, bindings listed, no deployment.

- [ ] **Step 5: Add the status route assertion**

```ts
it("reports demo status for both environments", async () => {
  const demo = await app.request("https://example.com/api/demo/status", {}, DEMO_ENV);
  expect(await demo.json()).toEqual({ demo: true, resetCron: "47 3 * * *" });
  const plain = await app.request("https://example.com/api/demo/status", {}, env as Env);
  expect(await plain.json()).toEqual({ demo: false });
});
```

Run: `pnpm --filter worker exec vitest run test/demo.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/worker/wrangler.toml packages/worker/scripts/deploy-demo.sh packages/worker/package.json packages/worker/test/demo.test.ts
git commit -m "chore(worker): add Cloudflare demo environment and deploy script"
```

---

### Task 11: Web demo store + landing CTA logic

**Files:**
- Create: `packages/web/src/stores/demo.ts`
- Create: `packages/web/src/landing-cta.ts`
- Test: `packages/web/src/stores/demo.test.ts`
- Test: `packages/web/src/landing-cta.test.ts`

**Interfaces:**
- Produces:
  - `DemoStatus { demo: boolean; resetCron?: string }`
  - `useDemoStore(): { demo: Ref<boolean>; resetCron: Ref<string | null>; load(): Promise<void> }`
  - `LandingCta` and `resolveLandingCta({ loggedIn, demo, needsSetup }): LandingCta`

- [ ] **Step 1: Write the failing web tests**

```ts
// packages/web/src/landing-cta.test.ts
import { describe, expect, it } from "vitest";
import { resolveLandingCta } from "./landing-cta";

describe("resolveLandingCta", () => {
  it("prioritizes demo, then console, setup, login", () => {
    expect(resolveLandingCta({ loggedIn: true, demo: true, needsSetup: false })).toEqual({ kind: "demo" });
    expect(resolveLandingCta({ loggedIn: true, demo: false, needsSetup: true })).toEqual({ kind: "console" });
    expect(resolveLandingCta({ loggedIn: false, demo: false, needsSetup: true })).toEqual({ kind: "setup" });
    expect(resolveLandingCta({ loggedIn: false, demo: false, needsSetup: false })).toEqual({ kind: "login" });
  });
});
```

```ts
// packages/web/src/stores/demo.test.ts
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { useDemoStore } from "./demo";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: vi.fn() };
});

const apiMock = vi.mocked(api);

describe("demo store", () => {
  beforeEach(() => { setActivePinia(createPinia()); apiMock.mockReset(); });

  it("loads demo status once and caches it", async () => {
    apiMock.mockResolvedValueOnce({ demo: true, resetCron: "47 3 * * *" });
    const store = useDemoStore();
    await store.load();
    await store.load();
    expect(store.demo).toBe(true);
    expect(apiMock).toHaveBeenCalledOnce();
  });

  it("degrades to non-demo on failure", async () => {
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const store = useDemoStore();
    await store.load();
    expect(store.demo).toBe(false);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter web exec vitest run src/landing-cta.test.ts src/stores/demo.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement the store and helper**

`stores/demo.ts` uses a cached in-flight promise so both Landing and AppLayout trigger only one request; catch failures to `demo=false`. `landing-cta.ts` is a pure function with the priority from spec §9.2.

- [ ] **Step 4: Run and verify pass**

Run: `pnpm --filter web exec vitest run src/landing-cta.test.ts src/stores/demo.test.ts`
Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/stores/demo.ts packages/web/src/landing-cta.ts packages/web/src/stores/demo.test.ts packages/web/src/landing-cta.test.ts
git commit -m "feat(web): add demo status store and landing CTA logic"
```

---

### Task 12: Public landing page + `/dashboard` routing

**Files:**
- Create: `packages/web/src/pages/LandingPage.vue`
- Create: `packages/web/src/demo.ts` (public demo credentials)
- Modify: `packages/web/src/router.ts`
- Modify: `packages/web/src/layouts/AppLayout.vue`
- Modify: `packages/web/src/pages/LoginPage.vue`
- Modify: `packages/web/src/pages/SetupPage.vue`
- Modify: `packages/web/src/pages/ForbiddenPage.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Test: `packages/web/src/router.test.ts` (route names/public guard)

**Interfaces:**
- Consumes: `useDemoStore`, `resolveLandingCta`, `DEMO_*` web constants.
- Produces: public `/` landing; dashboard at `/dashboard`; demo buttons call `auth.login` with the public credentials and push `/dashboard`.

- [ ] **Step 1: Write the failing router test**

```ts
// @vitest-environment happy-dom
import { setActivePinia, createPinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireAuthGuard, routes } from "./router";

vi.mock("./stores/auth", () => ({
  useAuthStore: () => ({
    user: null,
    fetchMe: async () => {},
    needsSetup: async () => false,
  }),
}));

describe("routes", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("keeps the landing public and the dashboard under /dashboard", () => {
    expect(routes.some((r) => r.path === "/" && r.name === "landing")).toBe(true);
    const home = routes.find((r) => r.name === "home")!;
    expect(home.children!.some((c) => c.path === "dashboard" && c.name === "dashboard")).toBe(true);
    expect(home.children!.some((c) => c.path === "" && c.name === "dashboard")).toBe(false);
  });

  it("lets / through and redirects /dashboard to login", async () => {
    expect(await requireAuthGuard({ path: "/", fullPath: "/" } as never)).toBe(true);
    expect(
      await requireAuthGuard({ path: "/dashboard", fullPath: "/dashboard" } as never),
    ).toEqual({ path: "/login", query: { redirect: "/dashboard" } });
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `pnpm --filter web exec vitest run src/router.test.ts`
Expected: FAIL — cannot resolve `./pages/LandingPage`, or the route assertions fail because no landing route/dashboard path exists yet.

- [ ] **Step 3: Implement routing/nav/redirects**

- `router.ts`: add `{ path: "/", name: "landing", component: LandingPage }`; change the AppLayout child dashboard path to `"dashboard"`; add `/` to `PUBLIC_PATHS`.
- `AppLayout.vue`: nav home and brand link to `/dashboard`.
- `LoginPage.vue`: default redirect `/dashboard`.
- `SetupPage.vue`: push `/dashboard`.
- `ForbiddenPage.vue`: back button to `/dashboard`.

- [ ] **Step 4: Implement the landing page and public credentials**

- `LandingPage.vue`: call `demoStore.load()`, `auth.fetchMe()`, `auth.needsSetup()` on mount; `resolveLandingCta`; demo buttons call `enterAs("admin"|"member")`; non-demo CTA routes to `/dashboard`, `/setup`, or `/login`. Build sections from spec §9.3 using existing `UiButton`/`UiCard`/theme tokens.
- `demo.ts`: export `DEMO_ADMIN_EMAIL`, `DEMO_MEMBER_EMAIL`, `DEMO_PASSWORD`, `GITHUB_URL`, `demoCredentials(role)`.
- `zh-CN.ts`: add `page.landing.*` keys and any new nav labels.

- [ ] **Step 5: Run tests and build**

Run: `pnpm --filter web exec vitest run src/router.test.ts src/landing-cta.test.ts src/stores/demo.test.ts`
Expected: PASS.
Run: `pnpm --filter web build`
Expected: build succeeds.

- [ ] **Step 6: Commit**

```bash
git add packages/web/src/pages/LandingPage.vue packages/web/src/demo.ts packages/web/src/router.ts packages/web/src/layouts/AppLayout.vue packages/web/src/pages/LoginPage.vue packages/web/src/pages/SetupPage.vue packages/web/src/pages/ForbiddenPage.vue packages/web/src/locales/zh-CN.ts packages/web/src/router.test.ts
git commit -m "feat(web): add public landing and move dashboard to /dashboard"
```

---

### Task 13: Demo banner + disable destructive UI controls

**Files:**
- Modify: `packages/web/src/layouts/AppLayout.vue`
- Modify: `packages/web/src/pages/admin/ConnectorsPage.vue`
- Modify: `packages/web/src/pages/admin/LlmProvidersPage.vue`
- Modify: `packages/web/src/pages/admin/QjIntegrationPage.vue`
- Modify: `packages/web/src/pages/admin/MembersPage.vue`
- Modify: `packages/web/src/pages/admin/TokensPage.vue`
- Modify: `packages/web/src/pages/admin/TrustPage.vue`
- Modify: `packages/web/src/pages/PatrolPage.vue`

**Interfaces:**
- Consumes: `useDemoStore`.
- Produces: demo banner; hidden/disabled create/edit/delete/save controls on config pages; workflow controls remain.

- [ ] **Step 1: Add the banner**

In `AppLayout.vue`, call `demoStore.load()` on mount. When `demoStore.demo`, render a banner above the router view: `演示环境 · 数据每日 03:47（UTC）重置 · 配置类写操作已禁用` with a `RouterLink` to `/`. Add the i18n key under `layout.demo`.

- [ ] **Step 2: Hide destructive controls**

In each listed page, use `const demo = useDemoStore()` and hide (or disable) the create/edit/delete/save buttons when `demo.demo` is true. Do not hide read actions, `connector.test`, `llmProvider.test`, `patrolTask.run`, case workflow buttons, attribution confirm/reject, or regression run.

- [ ] **Step 3: Verify**

Run: `pnpm --filter web build`
Expected: build succeeds.
Run: `pnpm --filter web exec vitest run src/stores/demo.test.ts src/landing-cta.test.ts src/router.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/web/src/layouts/AppLayout.vue packages/web/src/pages/admin/ConnectorsPage.vue packages/web/src/pages/admin/LlmProvidersPage.vue packages/web/src/pages/admin/QjIntegrationPage.vue packages/web/src/pages/admin/MembersPage.vue packages/web/src/pages/admin/TokensPage.vue packages/web/src/pages/admin/TrustPage.vue packages/web/src/pages/PatrolPage.vue
git commit -m "feat(web): add demo banner and hide destructive controls"
```

---

### Task 14: README and demo operations docs

**Files:**
- Modify: `README.md`
- Include: `docs/superpowers/specs/2026-12-09-demo-on-cloudflare-design.md`
- Include: `docs/superpowers/plans/2026-12-09-demo-on-cloudflare.md`

**Interfaces:**
- Produces: top-level online demo section, credentials, reset schedule, demo deployment commands, demo limitations.

- [ ] **Step 1: Add the online demo section**

After the license badge/progress paragraph, add:

```md
## 在线演示

- 地址：<https://caseloop.wangzixin1113.workers.dev>
- 一键体验：落地页选择「管理员视角」或「运营视角」；也可手动登录 `demo-admin@caseloop.dev` / `demo-member@caseloop.dev`，密码均为 `demo2026`
- 演示数据每日 03:47（UTC）自动重置；配置类写操作被 `demo_guarded` 拦截
- 演示搜索与 LLM 是固定样例（仅 demo 实例），不接真实外部服务
```

Replace the progress sentence `当前没有在线 demo...` with a link to the demo.

- [ ] **Step 2: Add demo deployment/ops section**

Document `[env.demo]`, resource names, secrets (`CREDENTIAL_KEY`, `DEMO_RESET_TOKEN`), `pnpm --filter worker run deploy:demo`, manual reset curl, and the note that the top-level `wrangler deploy` is the self-host template and is not run against the demo account.

- [ ] **Step 3: Run the full test suite**

Run: `pnpm -r test`
Expected: all existing + new tests pass.

Run the CI-equivalent type/build checks:

```bash
pnpm --filter @caseloop/core check:boundary
pnpm check:client-boundary
pnpm --filter @caseloop/core exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm --filter @caseloop/server exec tsc --noEmit
pnpm --filter @caseloop/api-client build
pnpm --filter @caseloop/cli build
pnpm --filter ./packages/mcp build
pnpm --filter web build
```

Expected: all commands exit 0.

- [ ] **Step 4: Commit docs and design**

```bash
git add README.md docs/superpowers/specs/2026-12-09-demo-on-cloudflare-design.md docs/superpowers/plans/2026-12-09-demo-on-cloudflare.md
git commit -m "docs: document the Cloudflare demo"
```

---

### Task 15: Deploy to Cloudflare and run the smoke checklist

**Files:**
- None (operational).

**Interfaces:**
- Consumes: `[env.demo]`, secrets, `deploy:demo`, `/api/demo/reset`.

- [ ] **Step 1: Set the demo secrets**

```bash
KEY=$(openssl rand -hex 32)
printf '%s' "$KEY" | pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY --env demo
RESET=$(openssl rand -hex 32)
printf '%s' "$RESET" | pnpm --filter worker exec wrangler secret put DEMO_RESET_TOKEN --env demo
echo "save this reset token: $RESET"
```

- [ ] **Step 2: Deploy and seed**

```bash
DEMO_RESET_TOKEN="$RESET" pnpm --filter worker run deploy:demo
```

Expected: migrations applied, web built, worker deployed, reset returns `{"ok":true}`.

- [ ] **Step 3: Run the smoke checklist from spec §12.2**

```bash
curl -fsS https://caseloop.wangzixin1113.workers.dev/api/health
curl -fsS https://caseloop.wangzixin1113.workers.dev/api/demo/status
```

Expected: `{"ok":true}` and `{"demo":true,"resetCron":"47 3 * * *"}`.

Then in a browser:

1. `/` shows the landing; both demo entries log in and land on `/dashboard`.
2. Dashboard counts, 12 cases, case detail #3 pending attribution can be confirmed.
3. Patrol page: 「立即运行」 produces a completed run and a hit.
4. Case #5 shows a passed regression + QJ metrics; #7 shows failed regression and `fixing`.
5. New case → capture snapshot → triage → agent attribution proposal → confirm.
6. Admin view: connector/LLM/member/token pages hide destructive controls or return `demo_guarded`.
7. Manual reset restores 12 cases and keeps the session valid.

- [ ] **Step 4: Commit any doc/URL corrections**

If the deploy reveals a wrong URL, resource name, or copy, update README/spec and commit:

```bash
git add README.md docs/superpowers/specs/2026-12-09-demo-on-cloudflare-design.md
git commit -m "docs: record demo deployment details"
```

---

## Self-Review Notes

- Spec coverage: §5 (config/accounts/hasher) → Tasks 1/3/10; §6 (seed) → Tasks 3/4/5; §7 (fixtures) → Tasks 7/8; §8 (guard) → Task 9; §9 (landing/routing) → Tasks 11/12/13; §10 (deploy) → Tasks 6/10/15; §11 (security) → Tasks 3/6/8/9; §12 (tests) → every task plus Task 14.
- Type consistency: `DemoSeedDeps` is shared by Tasks 3–6; `DEMO_ACCOUNT_IDS`/`DEMO_GUARDED_ACTIONS` are defined in Task 3 and consumed in Task 9; `demoSearch`/`demoLlmContent` are defined in Task 7 and consumed in Task 8.
- Review Focus tests are pinned in Tasks 1/2/6/8/9/10/12.
- The plan deliberately leaves copy, exact fixture prose, and landing layout to the builder (spec §13).
