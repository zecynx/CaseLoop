# A1 Core Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract CaseLoop's platform-neutral domain into `@caseloop/core` behind runtime ports, leaving `packages/worker` as the Cloudflare adapter, with zero product behavior change and all existing tests green.

**Architecture:** `packages/core` owns schema, domain, actions, consumers, cron, connector, credentials and auth primitives. `packages/worker` owns D1/KV/Queues/AI/ASSETS/Cron adapters plus Hono routes/middleware. Worker keeps temporary compatibility shims/wrappers so the existing 33 test files need no edits; A2 removes them.

**Tech Stack:** pnpm workspace, TypeScript, Drizzle ORM (SQLite schema), zod, WebCrypto, Cloudflare Workers/D1, Vitest, better-sqlite3 (core smoke only).

**Spec:** `docs/superpowers/specs/2026-12-07-a1-core-extraction-design.md`

## Global Constraints

- A1 is behavior-preserving. No new product features, no M6 code, no Node server, no Postgres, no demo/UI.
- `packages/core` must not import `packages/worker`, `cloudflare:*`, `hono`, `argon2-wasm-edge`, or `@cloudflare/*`.
- `packages/worker` may import `@caseloop/core`; never the reverse.
- Core uses `Database`, `SessionStore`, `PasswordHasher`, `JobQueue`, `ActionServices`; no `D1Database`, `KVNamespace`, `Queue`, or `Ai` types.
- `JobQueue.send` must accept `{ delaySeconds?: number }` from day one; M6 QJ polling depends on it.
- All existing worker test files must stay unmodified and green.
- Compatibility shims/wrappers must start with `// A1 compatibility shim; remove in A2.` and contain no business logic.
- No schema changes. Migrations move from `packages/worker/drizzle` to `packages/core/drizzle` byte-for-byte.
- Commands use pnpm; commits follow Conventional Commits (`refactor: ...`).
- Error envelopes, tenant isolation, audit redaction, credential fail-closed behavior, and best-effort queue semantics remain exactly as today.

## Review Focus

1. **Batch atomicity**: `db.batch([...])` becomes `db.unitOfWork((tx) => [...])`; the D1 adapter must still execute one atomic batch and return one `changes` per statement. Existing case/attribution/member tests pin this.
2. **Raw SQL change counts**: `db.run(sql).meta.changes` becomes `db.runSql(sql).changes`; a wrong mapping silently breaks token limits, member disable, and case dedupe.
3. **Password hashing boundary**: core actions must never import Argon2/WASM. `bootstrapTenant` and member actions receive `PasswordHasher`; worker injects the real one.
4. **Session store compatibility**: core session functions take `SessionStore`; `KVNamespace` must remain structurally assignable and sliding TTL/renewal behavior unchanged.
5. **Queue absence/failure**: missing queue bindings and send failures remain best-effort warnings, never action failures.
6. **Import cycles**: worker shims may import core; core must never import a shim. `pnpm --filter @caseloop/core exec tsc --noEmit` plus a `rg` check for forbidden imports.

---

## File Structure

### Create: `packages/core`

- `package.json`, `tsconfig.json`, `vitest.config.ts`, `drizzle.config.ts`
- `src/db/database.ts` — port types + `attachDatabaseOps`
- `src/db/schema.ts` — moved from worker
- `src/db/errors.ts` — moved from worker
- `src/errors.ts` — `ActionError` (moved early so auth can use it without moving actions)
- `src/runtime/services.ts` — `SessionStore`, `PasswordHasher`, `JobQueue`, `AiRunner`, `ActionServices`
- `src/queues.ts` — queue message interfaces
- `src/actions/*` — moved action modules + dispatch/registry/types
- `src/domain/capture.ts`, `src/domain/attribution-steps.ts` — moved with actions (they depend on action/connector ports)
- `src/attribution/consumer.ts`, `src/patrol/consumer.ts`, `src/enrich/consumer.ts`
- `src/audit/log.ts`
- `src/auth/token.ts`, `src/auth/session.ts`, `src/auth/bootstrap.ts`
- `src/connector/presets.ts`, `src/connector/rest.ts`
- `src/cron/cleanup.ts`, `src/cron/patrol-dispatch.ts`
- `src/crypto/credentials.ts`
- `src/domain/*`
- `src/index.ts`
- `test/support/sqlite.ts` — better-sqlite3 + migrations + `attachDatabaseOps`
- `test/db.test.ts`, `test/auth.test.ts`, `test/smoke.test.ts`

### Modify: `packages/worker`

- `package.json` — add `@caseloop/core: workspace:*`, `typecheck` script
- `wrangler.toml` — `migrations_dir = "../core/drizzle"`
- `vitest.config.ts` — read migrations from `../core/drizzle`
- `drizzle.config.ts` — remove (moves to core)
- `src/db/client.ts` — D1 adapter returning `Database`
- `src/db/schema.ts`, `src/db/errors.ts` — re-export shims
- `src/adapters/cloudflare/passwords.ts` — moved Argon2 code
- `src/adapters/cloudflare/services.ts` — `Env -> ActionServices`
- `src/auth/crypto.ts`, `src/auth/bootstrap.ts`, `src/auth/session.ts` — wrappers
- `src/actions/index.ts` — facade + core registration
- `src/actions/dispatch.ts` — wrapper injecting password hasher/services
- `src/actions/{types,registry,case,connector,llm-provider,patrol,snapshot,trust}.ts` — shims
- `src/domain/*` — shims
- `src/connector/{presets,rest}.ts`, `src/crypto/credentials.ts` — shims
- `src/patrol/consumer.ts`, `src/attribution/consumer.ts`, `src/cron/*` — wrappers
- `src/enrich/consumer.ts` — worker `handleQueue` + `processEnrichMessage` wrapper
- `src/env.ts`, `src/index.ts`, `src/middleware/auth.ts`, `src/routes/{actions,auth,webhooks}.ts` — new core imports

### Move

- `packages/worker/drizzle/*` → `packages/core/drizzle/*` (byte-identical)

---

### Task 1: Core scaffold, schema, migrations, Database port

**Files:**
- Create: `packages/core/package.json`, `packages/core/tsconfig.json`, `packages/core/vitest.config.ts`, `packages/core/drizzle.config.ts`
- Create: `packages/core/src/db/database.ts`, `packages/core/src/db/schema.ts`, `packages/core/src/db/errors.ts`, `packages/core/src/index.ts`
- Move: `packages/worker/drizzle/` → `packages/core/drizzle/`
- Create: `packages/core/test/support/sqlite.ts`, `packages/core/test/db.test.ts`
- Modify: `packages/worker/package.json`, `packages/worker/wrangler.toml`, `packages/worker/vitest.config.ts`
- Create: `packages/worker/src/db/client.ts` (replace), `packages/worker/src/db/schema.ts` (shim), `packages/worker/src/db/errors.ts` (shim)

**Interfaces:**
- Produces:
  - `packages/core/src/db/database.ts`: `DrizzleDb`, `QueryDb`, `DatabaseBatch`, `UnitOfWorkResult`, `DatabaseOperations`, `Database`, `attachDatabaseOps(db, ops)`
  - `packages/core/src/db/schema.ts`: all current table exports and types
  - `packages/worker/src/db/client.ts`: `createDb(env: Env): Database`, re-export `type DrizzleDb`
- Consumes: existing D1 schema and migrations; no behavior changes.

- [ ] **Step 1: Write the failing core DB test**

`packages/core/test/db.test.ts` uses `better-sqlite3`, `drizzle-orm/better-sqlite3`, `drizzle-orm/better-sqlite3/migrator`, and `attachDatabaseOps`. Assert:
- migrations apply from `packages/core/drizzle`;
- inserting `tenants` + `users` round-trips with `createdAt` as `Date`;
- duplicate `users.email` rejects;
- `db.unitOfWork((tx) => [tx.insert(tenants)..., tx.insert(users)...])` returns two results and both rows exist;
- `db.runSql(sql\`UPDATE users SET name = ...\`)` returns `{ changes: 1 }`.

Use `fileURLToPath(new URL("../drizzle", import.meta.url))` for the migrations folder.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @caseloop/core test`
Expected: FAIL because `@caseloop/core` does not exist yet.

- [ ] **Step 3: Scaffold the core package and move schema/migrations**

`package.json`:
```json
{
  "name": "@caseloop/core",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts", "./*": "./src/*.ts" },
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "db:generate": "drizzle-kit generate"
  }
}
```
Dependencies: `drizzle-orm`, `zod`. Dev: `better-sqlite3`, `@types/better-sqlite3`, `@types/node`, `drizzle-kit`, `typescript`, `vitest`. CI currently runs Node 20; pick a `better-sqlite3` major that supports it (if 13.x does not, pin 11.x or raise the Node floor deliberately).

`tsconfig.json` copies the QueryJudge core shape: extends `../../tsconfig.base.json`, `lib: ["ES2022","DOM","DOM.Iterable"]`, `types: ["node"]`, include `src`, `test`, `vitest.config.ts`.

`vitest.config.ts` includes `test/**/*.test.ts`, `pool: "forks"`, `testTimeout: 20_000`.

`drizzle.config.ts`:
```ts
dialect: "sqlite",
schema: "./src/db/schema.ts",
out: "./drizzle",
```

Move migrations with `git mv packages/worker/drizzle packages/core/drizzle`. Move `schema.ts` and `errors.ts` with `git mv`, then create the `database.ts` port by copying the QueryJudge pattern already validated in `../RelevanceEvaluation/packages/core/src/db/database.ts`.

- [ ] **Step 4: Run core DB test to verify it passes**

Run: `pnpm --filter @caseloop/core test`
Expected: PASS.

- [ ] **Step 5: Rewire the worker D1 adapter and paths**

`packages/worker/src/db/client.ts` must return `Database` and implement operations exactly like `../RelevanceEvaluation/packages/worker/src/db/client.ts`:
- `unitOfWork`: `build(db as unknown as DrizzleDb)`, `db.batch(statements as ...)`, map `result.meta.changes`
- `runSql`: `db.run(query).meta.changes`
- `allSql`: `db.all(query)`

`packages/worker/src/db/schema.ts` and `errors.ts` become one-line re-exports from `@caseloop/core/db/schema` and `@caseloop/core/db/errors`.

Update `packages/worker/wrangler.toml` `migrations_dir` to `../core/drizzle`; update `packages/worker/vitest.config.ts` to `readD1Migrations(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../core/drizzle"))`. Delete `packages/worker/drizzle.config.ts`; update any README command that references `packages/worker/drizzle` or `drizzle-kit generate` to `pnpm --filter @caseloop/core db:generate`.

Add `"@caseloop/core": "workspace:*"` to worker dependencies and a `"typecheck": "tsc --noEmit"` script. Move `drizzle-kit` from worker devDependencies to core devDependencies. Run `pnpm install`.

- [ ] **Step 6: Run worker DB tests**

Run: `pnpm --filter worker test test/db.test.ts test/db-m2.test.ts test/db-m3.test.ts test/db-m4.test.ts test/db-m5.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core packages/worker/package.json pnpm-lock.yaml packages/worker/wrangler.toml packages/worker/vitest.config.ts packages/worker/src/db
git commit -m "refactor: scaffold core package with database port"
```

---

### Task 2: Runtime ports, auth primitives, worker password adapter

**Files:**
- Create: `packages/core/src/errors.ts` (move `ActionError`), `packages/core/src/runtime/services.ts`, `packages/core/src/queues.ts`
- Create: `packages/core/src/auth/token.ts`, `packages/core/src/auth/session.ts`, `packages/core/src/auth/bootstrap.ts`
- Create: `packages/worker/src/adapters/cloudflare/passwords.ts`, `packages/worker/src/adapters/cloudflare/services.ts`
- Modify: `packages/worker/src/auth/crypto.ts`, `packages/worker/src/auth/bootstrap.ts`, `packages/worker/src/auth/session.ts`
- Modify: `packages/worker/src/actions/types.ts` only to re-export `ActionError` from core (keep the rest unchanged)
- Modify: `packages/worker/src/middleware/auth.ts` only for new imports
- Create: `packages/core/test/auth.test.ts`

**Interfaces:**
- Produces:
  - `ActionError` from `core/src/errors.ts` (status/code/issues unchanged)
  - `SessionStore`, `PasswordHasher`, `JobQueue<T>`, `AiRunner`, `ActionServices` from `runtime/services.ts`
  - `EnrichQueueMessage`, `PatrolQueueMessage`, `AttributionQueueMessage` from `queues.ts`
  - `bootstrapTenant(db: Database, input: BootstrapInput, passwords: PasswordHasher): Promise<BootstrapResult>`
  - `createSession(store: SessionStore, data)`, `readSession`, `readSessionWithRenewal`, `destroySession`
  - `API_TOKEN_PREFIX`, `generateToken()`, `hashApiToken(token)`
  - Worker `passwordHasher: PasswordHasher`, `hashPassword`, `verifyPassword`
- Note: `actions/types.ts` stays in the worker until Task 4. `ActionContext` is not changed in this task.
- Consumes: `Database` from Task 1.

- [ ] **Step 1: Write the failing core auth test**

`packages/core/test/auth.test.ts` uses the SQLite test DB helper from Task 1. Assert:
- `bootstrapTenant` with a fake hasher creates tenant/user/membership and writes the `bootstrap` sentinel atomically;
- a second bootstrap rejects with `ActionError(409, "bootstrap_conflict")`;
- session create/read/renew/destroy round-trips through an in-memory `SessionStore`;
- `generateToken()` is 64 hex chars and `hashApiToken` is deterministic SHA-256 hex.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @caseloop/core test test/auth.test.ts`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement ports and move auth primitives**

Copy `ActionError` into `packages/core/src/errors.ts` (same class body). Leave the worker's `actions/types.ts` untouched in this step; Step 4 replaces only its `ActionError` class with a re-export.

Define `AiRunner` in `runtime/services.ts`:
```ts
export interface AiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}
```
`domain/llm.ts` will alias `LlmAiBinding = AiRunner` when it moves in Task 3.

Split `packages/worker/src/auth/crypto.ts`:
- `generateToken` + `hashApiToken` + `API_TOKEN_PREFIX` → `packages/core/src/auth/token.ts`;
- Argon2 hash/verify → `packages/worker/src/adapters/cloudflare/passwords.ts`.

Move `auth/session.ts` to core, replacing `KVNamespace` with `SessionStore` and importing `generateToken` from `./token`.

Move `auth/bootstrap.ts` to core, adding a third `passwords: PasswordHasher` parameter and replacing `db.batch([...])` with:
```ts
await db.unitOfWork((tx) => [
  tx.insert(setupState).values(...),
  tx.insert(tenants).values(...),
  tx.insert(users).values(...),
  tx.insert(memberships).values(...),
]);
```
Keep `isUniqueViolation` mapping and return shape identical.

- [ ] **Step 4: Implement worker adapters and compatibility wrappers**

`adapters/cloudflare/passwords.ts` contains the current Argon2 WASM code and exports `hashPassword`, `verifyPassword`, `passwordHasher`.

`adapters/cloudflare/services.ts` exports:
```ts
export function actionServices(
  env: Partial<Env> | ActionServices | ActionEnvironment | undefined,
): ActionServices
```
It maps `CREDENTIAL_KEY|credentialKey`, `CASE_ENRICH|enrichQueue`, `CASE_PATROL|patrolQueue`, `CASE_ATTRIBUTION|attributionQueue`, `AI|ai`; wrap the Cloudflare `AI` binding with `{ run: (model, input) => env.AI!.run(model as never, input as never) }`. Accept the legacy `ActionEnvironment` shape (import the type from `../actions/types`, which remains the worker's local type until Task 4) so test helpers type-check.

`worker/src/auth/crypto.ts` re-exports token helpers from core and password helpers from the adapter.
`worker/src/auth/session.ts` re-exports core session functions/constants; `KVNamespace` remains structurally compatible.
`worker/src/auth/bootstrap.ts` keeps the old two-argument signature and injects `passwordHasher`.
`worker/src/middleware/auth.ts` imports `hashApiToken`, `readSessionWithRenewal`, `SESSION_TTL_SECONDS` from the worker wrappers/core; no behavior change.

In `worker/src/actions/types.ts`, replace the local `ActionError` class with `export { ActionError } from "@caseloop/core/errors";` and import/re-export it for existing code. Keep `ActionContext`, `ActionEnvironment`, `ActionDef`, `Permission`, `Actor` unchanged. This guarantees one `ActionError` identity between worker routes and core bootstrap.

Do not change `ActionContext`/`dispatch` in this task. The old shapes continue to work while actions are still in the worker.

- [ ] **Step 5: Run auth and crypto tests**

Run: `pnpm --filter worker test test/auth.test.ts test/crypto.test.ts test/session.test.ts test/members.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core packages/worker/src/adapters packages/worker/src/auth packages/worker/src/actions/types.ts packages/worker/src/middleware/auth.ts pnpm-lock.yaml
git commit -m "refactor: add runtime ports and auth adapters"
```

---

### Task 3: Move domain, connector, credentials, audit

**Files:**
- Move: `packages/worker/src/domain/case-machine.ts`, `snapshot-diff.ts`, `patrol-rules.ts`, `llm.ts`, `playbook.ts`, `trust.ts` → `packages/core/src/domain/`
- Keep in worker for Task 4: `packages/worker/src/domain/capture.ts`, `attribution-steps.ts`
- Move: `packages/worker/src/connector/*` → `packages/core/src/connector/*`
- Move: `packages/worker/src/crypto/credentials.ts` → `packages/core/src/crypto/credentials.ts`
- Move: `packages/worker/src/audit/log.ts` → `packages/core/src/audit/log.ts`
- Create shims: same worker paths for the moved `domain/*`, `connector/*`, `crypto/credentials.ts`, `audit/log.ts`

**Interfaces:**
- `connector/rest.ts` exports are unchanged; `actions/connector.ts` stays in the worker until Task 4, so `requireCredentialKey` is not touched here.
- `playbook`/`trust`/`case-machine`/`snapshot-diff`/`patrol-rules`/LLM signatures keep their current parameters except `DrizzleDb` → `Database`.
- `LlmAiBinding` remains exported from `domain/llm.ts` as `type LlmAiBinding = AiRunner`.
- `capture.ts` and `attribution-steps.ts` keep their current worker signatures until Task 4, so old consumers/actions still compile.

- [ ] **Step 1: Run the existing domain/connector tests as characterization**

Run: `pnpm --filter worker test test/patrol-rules.test.ts test/llm.test.ts test/attribution-steps.test.ts test/credentials.test.ts test/connectors.test.ts`
Expected: PASS before any moves. Record the output.

- [ ] **Step 2: Move files and adjust imports/types**

Use `git mv` for each file. Core files import `../db/database` and `../runtime/services`; worker shims are one-line `export * from "@caseloop/core/domain/..."` etc.

Do not change `capture.ts` or `attribution-steps.ts` in this task. They move in Task 4 together with the actions that use them.

- [ ] **Step 3: Run the same tests**

Run: `pnpm --filter worker test test/patrol-rules.test.ts test/llm.test.ts test/attribution-steps.test.ts test/credentials.test.ts test/connectors.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/core/src/domain packages/core/src/connector packages/core/src/crypto packages/core/src/audit packages/worker/src/domain packages/worker/src/connector packages/worker/src/crypto packages/worker/src/audit
git commit -m "refactor: move domain and connector logic into core"
```

---

### Task 4: Move actions, dispatch, registry

**Files:**
- Move: all `packages/worker/src/actions/*.ts` except the worker facade/wrappers to `packages/core/src/actions/`
- Move: `packages/worker/src/domain/capture.ts`, `packages/worker/src/domain/attribution-steps.ts` → core
- Create: `packages/core/src/actions/index.ts` (registration), `packages/core/src/actions/dispatch.ts`, `packages/core/src/actions/registry.ts`
- Rewrite: `packages/worker/src/actions/index.ts` as facade
- Create/modify worker wrappers/shims: `actions/dispatch.ts`, `actions/registry.ts`, `actions/types.ts`, `actions/case.ts`, `actions/connector.ts`, `actions/llm-provider.ts`, `actions/patrol.ts`, `actions/snapshot.ts`, `actions/trust.ts`
- Create worker shims for `domain/capture.ts`, `domain/attribution-steps.ts`

**Interfaces:**
- `dispatchAction(base: ActionDeps, actor, name, rawInput)` with `ActionDeps = { db: Database; services?: ActionServices; passwords: PasswordHasher; fetchFn?: typeof fetch }`
- Core `actions/types.ts` also exports a legacy `ActionEnvironment` interface with uppercase fields (`CREDENTIAL_KEY`, `CASE_ENRICH`, `CASE_PATROL`, `CASE_ATTRIBUTION`, `AI`) so existing test helpers type-check. Core code never uses it.
- Worker facade keeps the legacy call shape `{ db, kv?, env?, fetchFn? }`, injects `passwordHasher`, and maps `env` with `actionServices`.
- `enqueueAttribution(services: ActionServices, caseId, tenantId)`; `createCaseCore({ db, services }, ...)`.
- `requireCredentialKey(services: ActionServices)`.
- `member.invite` and `member.resetPassword` use `ctx.passwords.hash`; `token.create` uses core `generateToken`/`hashApiToken`.
- `capture.ts` uses `CaptureSnapshotDeps = { db: Database; services: ActionServices; fetchFn?: typeof fetch; actor?: Actor }`.
- Worker `domain/capture.ts` shim keeps a legacy `captureSnapshotCore(deps, input)` wrapper that accepts `{ db, env: Partial<Env> | ActionEnvironment, fetchFn?, actor? }` and maps `env` with `actionServices`. The old patrol consumer imports this path until Task 5.
- Worker `actions/snapshot.ts` keeps a legacy `captureSnapshotCore(deps, input)` wrapper with the same mapping for the old enrich consumer.
- Worker `actions/patrol.ts` keeps a legacy `patrolOpenCaseCore({ db, env, actor }, input)` wrapper for the old patrol consumer until Task 5.

- [ ] **Step 1: Run action-focused tests as characterization**

Run: `pnpm --filter worker test test/actions.test.ts test/actions-meta.test.ts test/tokens.test.ts test/token-scopes.test.ts test/members.test.ts test/cases.test.ts test/connectors.test.ts test/llm-providers.test.ts test/patrol-tasks.test.ts test/patrol-open-case.test.ts test/attributions.test.ts test/trust.test.ts test/playbooks.test.ts test/attribution-steps.test.ts test/snapshots.test.ts`
Expected: PASS before any moves.

- [ ] **Step 2: Move action modules and adapt ports**

In core `actions/types.ts`, move `ActionError` out and re-export it from `../errors` (`export { ActionError } from "../errors";`). There must be exactly one `ActionError` class identity across core.

Apply these mechanical replacements everywhere:
- `import type { DrizzleDb } from "../db/client"` → `import type { Database } from "../db/database"`; `DrizzleDb` → `Database`.
- `ctx.env.CASE_ENRICH` → `ctx.services.enrichQueue`; `CASE_PATROL` → `ctx.services.patrolQueue`; `CASE_ATTRIBUTION` → `ctx.services.attributionQueue`; `ctx.env.AI` → `ctx.services.ai`; `ctx.env.CREDENTIAL_KEY` → `ctx.services.credentialKey`.
- `requireCredentialKey(ctx.env)` → `requireCredentialKey(ctx.services)`.
- `hashPassword(x)` → `ctx.passwords.hash(x)`.
- `db.run(sql\`...\`)` + `.meta.changes` → `db.runSql(sql\`...\`)` + `.changes` at `actions/token.ts:74`, `actions/case.ts:194`, `actions/member.ts:146`, `actions/member.ts:213`.
- `db.batch([...])` → `db.unitOfWork((tx) => [...])` at `actions/case.ts:244`, `actions/case.ts:475`, `actions/attribution.ts:126/180/294/315`, `actions/member.ts:70`, `domain/capture.ts:219`. Build every statement inside the callback and use `tx.insert/update` instead of `db.insert/update`; this matters for `attributionEvent`, which is currently built before the batch. (`auth/bootstrap.ts` was already converted in Task 2.)
- `createCaseCore`/`patrolOpenCaseCore` deps: `{ db, services }` / `{ db, services, actor }`.

Move all action registration into core `actions/index.ts`; import it for side effects from core `index.ts`.

- [ ] **Step 3: Implement worker facade/wrappers**

`worker/src/actions/dispatch.ts` exports `dispatchAction`, `redact`, `scopeAllows`. Its `dispatchAction` accepts the legacy `{ db, kv?, env?, fetchFn? }`, maps `env` via `actionServices`, injects `passwordHasher`, and delegates to core.

`worker/src/actions/index.ts` imports `@caseloop/core/actions/index` for registration, re-exports core types/registry and the worker `dispatchAction`.

Shims for `case/connector/llm-provider/trust` re-export the core module with no logic. `patrol`/`snapshot`/`domain/capture` additionally expose the legacy wrappers listed in Interfaces.

- [ ] **Step 4: Run the same action tests**

Run the exact command from Step 1.
Expected: PASS.

- [ ] **Step 5: Run full worker suite to catch cross-module regressions**

Run: `pnpm --filter worker test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/actions packages/worker/src/actions
git commit -m "refactor: move actions and dispatch into core"
```

---

### Task 5: Move consumers and cron

**Files:**
- Move: `packages/worker/src/enrich/consumer.ts` business logic → `packages/core/src/enrich/consumer.ts`
- Move: `packages/worker/src/patrol/consumer.ts` → `packages/core/src/patrol/consumer.ts`
- Move: `packages/worker/src/attribution/consumer.ts` → `packages/core/src/attribution/consumer.ts`
- Move: `packages/worker/src/cron/cleanup.ts`, `patrol-dispatch.ts` → core
- Rewrite worker `enrich/consumer.ts` as `handleQueue` + `processEnrichMessage` wrapper
- Create worker wrappers: `patrol/consumer.ts`, `attribution/consumer.ts`, `cron/cleanup.ts`, `cron/patrol-dispatch.ts`

**Interfaces:**
- `processEnrichMessage(deps: { db: Database; services: ActionServices; fetchFn: typeof fetch }, body)`
- `processPatrolMessage(deps: { db: Database; services: ActionServices; fetchFn: typeof fetch }, message)`
- `processAttributionMessage(deps: { db: Database; services: ActionServices; fetchFn: typeof fetch }, message)`
- `runSnapshotRetention(db: Database)`
- `dispatchDuePatrolTasks(db: Database, queue?: JobQueue<PatrolQueueMessage>)`
- Worker wrappers keep legacy signatures:
  - `processEnrichMessage(env: Env, fetchFn, body)`
  - `processPatrolMessage({ db, env, fetchFn, ai? }, message)`
  - `processAttributionMessage({ db, env, fetchFn, ai? }, message)`
  - `dispatchDuePatrolTasks(db, env: Env)`

- [ ] **Step 1: Run consumer/cron tests as characterization**

Run: `pnpm --filter worker test test/enrich.test.ts test/patrol-consumer.test.ts test/attribution-consumer.test.ts test/snapshots.test.ts`
Expected: PASS.

- [ ] **Step 2: Move consumers/cron and replace Env with services**

Replace `env: Env` in core deps with `services: ActionServices`; replace `createDb(env)` with the injected `db`; replace `env.CREDENTIAL_KEY`/`env.AI`/queues with `services.*`; keep all business failure/ack semantics unchanged.

Worker `handleQueue` builds one `db` and `services` per batch and calls core consumers. Unknown queues still ack.

- [ ] **Step 3: Run the same tests**

Run the exact command from Step 1.
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/core/src/enrich packages/core/src/patrol packages/core/src/attribution packages/core/src/cron packages/worker/src/enrich packages/worker/src/patrol packages/worker/src/attribution packages/worker/src/cron
git commit -m "refactor: move queue consumers and cron into core"
```

---

### Task 6: Worker wiring, env, routes, full verification

**Files:**
- Modify: `packages/worker/src/index.ts`
- Modify: `packages/worker/src/env.ts`
- Modify: `packages/worker/src/routes/actions.ts`, `routes/webhooks.ts`, `routes/auth.ts`
- Modify: `packages/worker/src/middleware/auth.ts`
- Modify: `packages/worker/src/actions/index.ts` if needed for facade completeness
- Modify: `packages/core/src/index.ts` to export the public core surface

**Interfaces:**
- `core/src/index.ts` exports: `./actions`, `./db/database`, `./db/schema`, `./runtime/services`, `./queues`, `./auth/session`, `./auth/token`, `./auth/bootstrap`, `./errors`.
- `Env` imports queue message types from `@caseloop/core/queues` and re-exports them for compatibility.
- Worker scheduled handler calls `runSnapshotRetention(createDb(env))` and `dispatchDuePatrolTasks(createDb(env), env.CASE_PATROL)`.
- Routes call the worker `dispatchAction` facade with `{ db, env: c.env }`; `kv` optional/ignored.

- [ ] **Step 1: Wire the worker entry and routes**

Update imports to core; remove any direct use of moved modules. Keep `app` export, Hono middleware, error envelope, ASSETS delegation, and queue/scheduled handlers unchanged.

- [ ] **Step 2: Run full test suite**

Run: `pnpm -r test`
Expected: all packages pass, including core tests.

- [ ] **Step 3: Run typechecks and web build**

Run:
```bash
pnpm --filter @caseloop/core exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm --filter web build
```
Expected: all pass.

- [ ] **Step 4: Verify the Worker bundle**

Run: `pnpm --filter worker exec wrangler deploy --dry-run`
Expected: build succeeds; no missing module or binding errors.

- [ ] **Step 5: Verify core has no forbidden imports**

Run:
```bash
rg -n "cloudflare:|@cloudflare/|from \"hono|from \"\\.\\./.*worker|argon2-wasm-edge|KVNamespace|D1Database" packages/core/src
```
Expected: no matches.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/index.ts packages/worker/src
git commit -m "refactor: wire worker to core services"
```

---

### Task 7: Core dispatch smoke test, docs, cleanup markers

**Files:**
- Modify: `packages/core/test/smoke.test.ts`
- Modify: `README.md` (repo structure, migration commands, core package)
- Modify: `.github/workflows/ci.yml` only if `pnpm -r test` needs no change (it should not)
- Create: `docs/2026-12-07-a1-core-extraction-walkthrough.md`

**Interfaces:**
- Core smoke test dispatches `case.create` through `dispatchAction` with a fake `PasswordHasher`, fake `JobQueue`, and the SQLite `Database`.
- No production code changes unless a test exposes a bug.

- [ ] **Step 1: Extend the core smoke test to dispatch an action**

In `packages/core/test/smoke.test.ts`:
- import `dispatchAction` and core actions side-effect import;
- create a `tenant_admin` actor;
- fake hasher `{ hash: async (p) => "hash:"+p, verify: async () => true }`;
- fake enrich queue recording bodies;
- dispatch `case.create` with `{ query: "蓝牙耳机 延迟", severity: "high" }`;
- assert returned case status `new`, one `cases` row, one `audit_logs` row, and one queued enrich message.

- [ ] **Step 2: Run core tests**

Run: `pnpm --filter @caseloop/core test`
Expected: PASS.

- [ ] **Step 3: Update README**

Add `packages/core` to the repo structure table. Change migration generation command to `pnpm --filter @caseloop/core db:generate`. Note that A1 keeps worker compatibility shims until A2.

- [ ] **Step 4: Write the walkthrough**

Record exact commands and outputs for:
- core test
- worker test
- both typechecks
- web build
- wrangler dry-run
- forbidden-import rg
Include any deviation and why.

- [ ] **Step 5: Full final verification**

Run:
```bash
pnpm -r test
pnpm --filter @caseloop/core exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm --filter web build
pnpm --filter worker exec wrangler deploy --dry-run
```
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add packages/core/test README.md docs/2026-12-07-a1-core-extraction-walkthrough.md
git commit -m "docs: record a1 core extraction verification"
```

---

## Self-Review

- Spec coverage: core package, ports, worker adapter, schema/migrations, auth, domain, actions, consumers/cron, worker wiring, Node/SQLite smoke, docs — all have tasks.
- Behavior preservation: every task verifies existing tests; A1 does not change schema or API.
- Type consistency: `Database`, `ActionServices`, `ActionDeps`, `dispatchAction`, consumer deps, queue messages are defined once and reused.
- Review Focus mapping: batch atomicity → Task 4/5 tests; raw SQL changes → Task 4; password boundary → Task 2/4; session compatibility → Task 2; queue absence → Task 4/5; import cycles → Task 6/7.
- Scope: no Node server, Postgres, demo, Landing, UI, or M6 work in this plan.
