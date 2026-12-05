# M3 被动通道 + 补全 Agent + Trust 策略执行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落地被动上报通道（Web 表单 + webhook）、补全 Agent（case 创建后自动重放 query 抓快照补全上下文，Queue 驱动）、trust 策略执行语义（逐动作 auto/confirm 配置 + token actor 强制）与 API token 权限范围（scopes），并清理 M2 终审确认的 backlog 小项。

**Architecture:** 沿用 M1/M2：全部领域操作经命令层 dispatch。补全 Agent 为 Cloudflare Queues 驱动的消费者（row 即重试状态，业务错误 ack、系统错误 retry），复用 M2 快照机制（`trigger: "enrichment"`）。trust 策略为租户级 per-action 覆盖表，默认取动作的 `trustDefault` 元数据；dispatch 在权限检查后强制执行：token actor 调 confirm 类动作 → `403 trust_requires_human`。token scopes 为 api_tokens 上的 JSON 数组（`["*"]` 或动作名/前缀），dispatch 同步强制。

**Tech Stack:** 沿用 M1/M2：Cloudflare Workers + Hono 4 + D1 (Drizzle) + KV + Queues + Cron；Vue 3.5 + Pinia + vue-i18n；Vitest 4 + vitest-pool-workers。

**Spec:** `docs/2026-12-05-search-badcase-design.md`（M3 范围：被动通道（表单/API/webhook）+ 补全 Agent；信任策略 :90-91 行定案；Agent token 权限范围 :90 行；上报入口页 :98 行）

## Global Constraints

- M1/M2 全部 Global Constraints 继续生效（Workers-only、错误信封、命令层强制、审计脱敏、i18n、Conventional Commits、测试约定、凭据 fail-closed）。本文件只列 M3 新增：
- **所有领域写操作必须经命令层 dispatch**——webhook 路由也只是 `case.create` 的薄封装，不直接写库。
- Trust 策略：租户级覆盖表 `trust_policies(tenantId, action, trust)`，有效值 = 覆盖行 ?? 动作 `trustDefault`。dispatch 强制：actor 为 token 且有效 trust = "confirm" → `403 trust_requires_human`。人类用户（session）不受此限制。不做通用策略引擎。
- Token scopes：`api_tokens.scopes` JSON 数组（nullable = 视为 `["*"]`）。匹配规则：`"*"` 全允许；`"case.*"` 前缀匹配；精确名匹配。不匹配 → `403 token_scope_denied`。M1 已发 token 无 scopes 列 → null → 全允许（向后兼容）。
- 补全触发：`case.create` 成功（任意 source）后在 handler 内 best-effort `env.CASE_ENRICH.send({ caseId, tenantId })`；binding 缺失时记日志跳过，不影响创建。消费者幂等：case 已有 kind:"evidence" 且 payload.type=="enrichment" 的事件 → 跳过（重投递不产生重复快照/事件）。
- 补全失败（无连接器、fetch/解密失败）→ 写 kind:"evidence"、payload `{type:"enrichment_failed", code, message}` 事件后 **ack**（业务错误不重试）；D1 等系统性错误 → `message.retry()`。错误消息必须经 M2 `sanitizeErrorMessage` 凭据清洗。
- 补全复用 M2 快照机制：`snapshot.ts` 提炼共享内部函数供 action handler 与队列消费者共用（同一 persistence 路径，trigger="enrichment"）。消费者选租户的第一个连接器（`ORDER BY createdAt ASC LIMIT 1`）。
- 队列：`[[queues.producers]] binding = "CASE_ENRICH" queue = "case-enrich"` + `[[queues.consumers]] queue = "case-enrich" max_batch_size = 10 max_retries = 3`；默认导出加 `queue` handler 按 `batch.queue` 分发，未知队列 ack + 日志。**不得破坏 fetch 委托与 scheduled handler。**
- Webhook：`POST /api/webhooks/report`，Bearer token 认证（复用 requireAuth），body `{query, description?, severity?}` → dispatch `case.create` source="webhook"；响应 `201 { caseId, deduped? }`。错误沿用 M1 envelope。
- 迁移：`pnpm --filter worker exec drizzle-kit generate`，检查 SQL 只含本批变更。

## Review Focus

1. **Trust 强制**：token 调 `case.confirmAttribution`（默认 confirm）→ `403 trust_requires_human`；`trust.set` 翻为 auto 后同 token 成功（→ Task 2 测试）。
2. **Scope 强制**：scopes `["case.*"]` 的 token 调 `connector.create` → `403 token_scope_denied`，调 `case.list` 成功；scopes null 的旧 token 全允许（→ Task 3 测试）。
3. **补全幂等**：同一消息重投递 → 不重复快照、不重复事件（→ Task 5 测试）。
4. **补全失败路径**：无连接器时 case 仍在、失败事件写入、消息 ack 不 retry（→ Task 5 测试）。
5. **Webhook 认证**：无/无效 Bearer → 401；viewer 角色 token 调 webhook（case.create 需 member+）→ 403 forbidden（→ Task 4 测试）。

---

### Task 1: D1 迁移——trust_policies + api_tokens.scopes

**Files:**
- Modify: `packages/worker/src/db/schema.ts`
- Create: `packages/worker/drizzle/0002_*.sql`（drizzle-kit 生成）
- Test: `packages/worker/test/db-m3.test.ts`

**Interfaces:**
- Produces（后续任务依赖）：

```ts
export const trustPolicies = sqliteTable("trust_policies", {
  tenantId: text("tenant_id").notNull(),
  action: text("action").notNull(),
  trust: text("trust", { enum: ["auto", "confirm"] }).notNull(),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.action] })]);
// api_tokens 追加列：scopes: text("scopes")   // JSON 数组，nullable（null = ["*"]）
```

- Consumes: M1/M2 schema 结构。

- [ ] **Step 1: Write the failing test**

`test/db-m3.test.ts`：(1) trust_policies 复合主键——同 (tenantId, action) 二次 insert 报错，不同 tenant 同 action 可共存；(2) api_tokens 新列 scopes 默认 null（ insert 不提供 scopes → select 为 null），提供 JSON 数组 roundtrip 一致。

```ts
describe("m3 schema", () => {
  it("trust_policies composite pk rejects duplicate (tenant, action)", async () => {});
  it("api_tokens.scopes defaults to null and roundtrips json array", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/db-m3.test.ts` → FAIL

- [ ] **Step 3: Implement** — schema.ts 追加表与列；drizzle-kit generate；检查 SQL 只含本批（CREATE trust_policies + ALTER api_tokens ADD scopes）。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: m3 schema for trust policies and token scopes"`

### Task 2: Trust 策略执行（domain + dispatch 强制 + trust 动作）

**Files:**
- Create: `packages/worker/src/domain/trust.ts`, `packages/worker/src/actions/trust.ts`
- Modify: `packages/worker/src/actions/dispatch.ts`（token actor confirm 强制）、`packages/worker/src/actions/index.ts`
- Test: `packages/worker/test/trust.test.ts`

**Interfaces:**
- Produces:

```ts
// src/domain/trust.ts
export type Trust = "auto" | "confirm";
export async function resolveTrust(db: DrizzleDb, tenantId: string, action: RegisteredAction): Promise<Trust>; // 覆盖行 ?? action.trustDefault
// src/actions/trust.ts — 注册到 registry
"trust.list":  input {} → { rows: Array<{ action: string; trustDefault: Trust; trust: Trust; overridden: boolean }> }；permission role:[tenant_admin, member, viewer]；trustDefault: "auto"；audit entity "trust_policy"。
"trust.set":   input { action: string, trust: "auto"|"confirm" } → { action, trust }；action 必须存在于 registry 否则 400 invalid_params；permission role:[tenant_admin]；trustDefault: "auto"；upsert 覆盖行；audit entity "trust_policy"。
// dispatch 强制（在权限检查之后、handler 之前）：
//   if (actor.type === "token" && (await resolveTrust(...)) === "confirm") → ActionError(403, "trust_requires_human")
```

- `Actor` 需有 `type: "user" | "token"` 可判别（若 M1 Actor 无此字段，在本任务补上并同步 resolveTokenActor/requireAuth 产出）。
- Consumes: Task 1 表；M1 dispatch/Actor/registry。

- [ ] **Step 1: Write the failing test**

```ts
describe("trust policy", () => {
  it("token actor calling confirm-default action → 403 trust_requires_human", async () => { /* case.confirmAttribution */ });
  it("after trust.set flips to auto, same token succeeds", async () => {});
  it("session user is unaffected by trust policy", async () => {});
  it("trust.set with unknown action → 400 invalid_params; list shows override flag", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/trust.test.ts` → FAIL

- [ ] **Step 3: Implement** — domain 纯函数 + 两个动作 + dispatch 插入强制点（注意只在 token actor 分支查库，避免人类路径多余查询）。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: trust policy enforcement and trust actions"`

### Task 3: Token scopes（create 输入 + dispatch 强制）

**Files:**
- Modify: `packages/worker/src/actions/token.ts`（create/list 含 scopes）、`packages/worker/src/actions/dispatch.ts`（scope 检查）、`packages/worker/src/middleware/auth.ts`（resolveTokenActor 解析 scopes 进 actor）
- Test: `packages/worker/test/token-scopes.test.ts`

**Interfaces:**
- Produces:

```ts
// Actor 追加：scopes: string[]（user actor 恒 ["*"]；token actor 从 api_tokens.scopes 解析，null → ["*"]）
export function scopeAllows(scopes: string[], action: string): boolean; // "*" 全允许；"case.*" 前缀匹配；精确匹配
// dispatch 强制（权限检查后）：!scopeAllows(actor.scopes, name) → ActionError(403, "token_scope_denied")
// token.create input 追加：scopes?: string[]（元素需匹配 /^(\*|[a-z]+\.\*|[a-z]+\.[a-zA-Z]+)$/，默认 ["*"] 即存 null）
// token.list output 追加：scopes: string[]（null 显示 ["*"]）
```

- Consumes: Task 1 列；Task 2 dispatch 强制点（两个检查共存）。

- [ ] **Step 1: Write the failing test**

```ts
describe("token scopes", () => {
  it("scope ['case.*'] token: case.list ok, connector.create → 403 token_scope_denied", async () => {});
  it("legacy null-scope token allows everything", async () => {});
  it("create with invalid scope string → 400 invalid_params; list echoes scopes", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/token-scopes.test.ts` → FAIL

- [ ] **Step 3: Implement** — 按接口；scope 匹配为纯函数。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: api token scopes enforcement"`

### Task 4: Webhook 上报入口

**Files:**
- Create: `packages/worker/src/routes/webhooks.ts`
- Modify: `packages/worker/src/index.ts`（挂载路由）
- Test: `packages/worker/test/webhooks.test.ts`

**Interfaces:**
- Produces: `POST /api/webhooks/report` — requireAuth（Bearer 主用，session 也可用）；body zod：`{ query: string(1..500), description?: string, severity?: CaseSeverity }`；→ dispatch `case.create` with `source: "webhook"`；成功 `201 { caseId, deduped? }`；ActionError 按既有映射（403 forbidden / 409 等 envelope）。挂载：`app.route("/api/webhooks", webhooks)`（保持 fetch 委托不变）。
- Consumes: M1 requireAuth/envelope；Task 2/3 dispatch（token scope/trust 自然生效）。

- [ ] **Step 1: Write the failing test**

```ts
describe("webhook report", () => {
  it("bearer token creates case with source webhook and returns 201", async () => {});
  it("no token → 401; invalid json body → 400 invalid_params", async () => {});
  it("viewer-role token → 403 forbidden (case.create permission)", async () => { /* 若 viewer token 不可得，用 scope/trust 等价断言并说明 */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/webhooks.test.ts` → FAIL

- [ ] **Step 3: Implement** — 薄封装路由；body 解析失败同 actions 桥 → 400 invalid_params。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: webhook report endpoint"`

### Task 5: 补全 Agent（队列消费者 + 共享 capture 内核）

**Files:**
- Create: `packages/worker/src/enrich/consumer.ts`
- Modify: `packages/worker/src/actions/snapshot.ts`（提炼共享内核导出）、`packages/worker/src/actions/case.ts`（create 后 enqueue）、`packages/worker/src/index.ts`（queue handler）、`packages/worker/wrangler.toml`（queues 配置）、`packages/worker/src/env.ts`（CASE_ENRICH binding）
- Test: `packages/worker/test/enrich.test.ts`

**Interfaces:**
- Produces:

```ts
// actions/snapshot.ts 追加导出（action handler 与消费者共用同一 persistence 路径）
export async function captureSnapshotCore(deps: { db: DrizzleDb; env: Env; fetchFn?: typeof fetch }, input: {
  tenantId: string; connectorId: string; query: string; caseId?: string; trigger: "manual" | "enrichment" | "patrol" | "regression";
}): Promise<SnapshotDto>;  // 内部：解密 → fetchSearch → truncate → diff → insert + case 事件（复用现有逻辑）
// enrich/consumer.ts
export interface EnrichMessageBody { caseId: string; tenantId: string }
export async function processEnrichMessage(env: Env, fetchFn: typeof fetch, body: EnrichMessageBody): Promise<void>; // 幂等检查 → 选连接器（ORDER BY createdAt ASC LIMIT 1）→ captureSnapshotCore(trigger:"enrichment") → 成功写 evidence {type:"enrichment", snapshotId, itemCount}；业务失败写 evidence {type:"enrichment_failed", code, message(redacted)} 后返回（ack）；系统错误 throw（调用方 retry）
export async function handleQueue(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void>; // 按 batch.queue 分发，未知队列 ack + console.warn
// actions/case.ts create handler 末尾：best-effort env.CASE_ENRICH?.send({ caseId: out.id, tenantId })（binding 缺失 console.warn 不阻断）
```

- 幂等检查：case 事件中已存在 `kind:"evidence"` 且 payload.type=="enrichment" → 直接返回。
- Consumes: Task 1–4；M2 snapshot/connector/credentials 全部。

- [ ] **Step 1: Write the failing test**

```ts
describe("enrichment consumer", () => {
  it("creates enrichment snapshot + event for a fresh case", async () => { /* fake fetch + stub connector */ });
  it("redelivery is idempotent: no second snapshot/event", async () => {});
  it("no connector → failed event written, no throw (ack)", async () => {});
  it("fetch failure → failed event with redacted credentials", async () => { /* auth value 不出现在 message */ });
  it("case.create enqueues enrich message (fake CASE_ENRICH binding)", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/enrich.test.ts` → FAIL

- [ ] **Step 3: Implement** — 提炼共享内核（行为不变，snapshot.capture action 改调内核）；消费者按接口；queue handler 挂默认导出（不动 fetch/scheduled）；wrangler.toml 与 env.ts 追加 binding。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: enrichment agent queue consumer"`

### Task 6: Web 上报入口页

**Files:**
- Create: `packages/web/src/pages/ReportPage.vue`
- Modify: `packages/web/src/router.ts`、`packages/web/src/layouts/AppLayout.vue`、`packages/web/src/locales/zh-CN.ts`
- Test: 无新测试文件（沿用既有 harness 验证）

**Interfaces:**
- Produces: 路由 `/report`（member + tenant_admin 可见导航；viewer 隐藏，worker 权限兜底）；极简表单（query 必填 + description + severity 可选）；提交调 `apiAction("case.create", ...)`；成功后跳转 `/cases/:id` 并带一次性 notice「补全 Agent 正在重放抓取，稍后在时间线查看 enrichment 事件」（i18n key）；deduped 时跳转既有 case 并提示。
- Consumes: M2 apiAction/路由/导航基件；Task 4 的 source 语义（Web 表单 source=manual，不另建入口）。

- [ ] **Step 1: Implement** — 按接口；表单提交错误映射沿用 KNOWN_ERRORS 模式。

- [ ] **Step 2: Verify** — `pnpm --filter web build` 通过；`pnpm -r test` 全绿

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: report intake page"`

### Task 7: Web Trust 策略设置页 + Token scopes 输入

**Files:**
- Create: `packages/web/src/pages/admin/TrustPage.vue`
- Modify: `packages/web/src/pages/admin/TokensPage.vue`（create 表单加 scopes 输入、list 显示 scopes）、`packages/web/src/router.ts`、`packages/web/src/layouts/AppLayout.vue`、`packages/web/src/locales/zh-CN.ts`
- Test: 无新测试文件

**Interfaces:**
- Produces: 路由 `/admin/trust`（tenant_admin）；动作列表（name、默认 trust、当前有效值、覆盖标记）+ 每行 auto/confirm 切换调 `trust.set`；TokensPage create 表单加 scopes 逗号分隔输入（空 = 全部），list 列显示 scopes。
- Consumes: Task 2/3 动作；M2 admin 页模式。

- [ ] **Step 1: Implement** — 按接口。

- [ ] **Step 2: Verify** — `pnpm --filter web build` 通过；`pnpm -r test` 全绿

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: trust policy admin page and token scopes ui"`

### Task 8: M2 backlog 清理（终审 triage 确认项）

**Files:**
- Modify: `packages/worker/src/connector/rest.ts`（dedupe-then-slice + query auth params.set）、`packages/worker/src/routes/actions.ts`（meta 逐 action try/catch，失败跳过 + console.warn）、`packages/worker/src/actions/connector.ts`（update 写前解密校验；delete/test 审计 entityId）、`packages/web/src/pages/CaseDetailPage.vue`（loadDetail keep-last-good；KNOWN_ERRORS 补 invalid_connector_config）、`packages/web/src/pages/admin/ConnectorsPage.vue`（delete 按钮 + 确认）、`packages/web/index.html`（favicon 链接，inline svg data URI）
- Test: `packages/worker/test/connector.test.ts`（调整 slice 语义用例）、`packages/worker/test/connectors.test.ts`（delete/test 审计 entityId 断言）

**Interfaces:**
- Produces: rest.ts 映射后先 dedupe 再 slice(size)；query auth 用 `params.set`；meta 端点单 action 转换失败跳过不 500；connector.update 先解密校验旧 auth 再写；delete/test 审计带 entityId（dispatch 允许 audit.entityId 从 input 推导——扩展现有约定，保持向后兼容）；web 上述 UX 修复。
- Consumes: M2 全部。

- [ ] **Step 1: Write/adjust failing tests** — slice-after-dedupe 用例（`size=3, [a,a,b,c]` → `[a,b,c]` 截断到 size 内唯一项保留）；delete/test 审计 entityId 断言；meta 端点容错用例（构造一个转换失败的 action 仍 200 且其余 actions 返回）。

- [ ] **Step 2: Run tests to verify failures** — 针对性 FAIL

- [ ] **Step 3: Implement** — 按上述清单逐项。

- [ ] **Step 4: Verify** — `pnpm -r test` 全绿；`pnpm --filter web build` 通过

- [ ] **Step 5: Commit** — `git add -A && git commit -m "fix: m2 backlog cleanup (connector mapping order, meta resilience, audit entity ids, web polish)"`

### Task 9: 文档 + 端到端走查

**Files:**
- Modify: `README.md`

**Interfaces:**
- Produces: README 更新（webhook 入口、补全 Agent 工作机制与幂等/失败语义、trust 策略配置与默认值表、token scopes 语法、队列配置、M3 动作清单）；走查记录。

- [ ] **Step 1: 端到端走查** — `pnpm --filter worker dev` + `pnpm --filter web dev`：bootstrap → 建连接器 → /report 上报（观察 enrichment 事件出现）→ webhook curl 上报 → token scopes 限定 token 调 confirm 动作验证 403 trust_requires_human → trust.set 翻 auto 后成功 → /admin/trust 页面切换。记录结果。

- [ ] **Step 2: README 更新**

- [ ] **Step 3: Verify** — `pnpm -r test` 全绿 + `pnpm --filter web build` 通过

- [ ] **Step 4: Commit** — `git add -A && git commit -m "docs: m3 walkthrough and readme updates"`

## Self-Review 记录

- Spec 覆盖：被动通道表单（T6）、API（M2 已有 case.create）、webhook（T4）、补全 Agent（T5 + T1 迁移无 LLM——LLM provider 属 M4/M5）、trust 策略 :90-91 行（T2 + T7 UI）、token 权限范围 :90 行（T3）；M2 backlog（T8）；文档（T9）。
- 类型一致性：`Trust/resolveTrust/scopeAllows/EnrichMessageBody/captureSnapshotCore` 跨任务核对一致；`trust_requires_human`/`token_scope_denied` 错误码统一；trigger 枚举与 M2 snapshots 表一致。
- Review Focus 五条已映射到 T2/T3/T4/T5 测试。
- 裁决记录：上报后"立即展示快照"（spec :98）因补全异步化改为跳转详情页提示——Queue 驱动是 spec :88 的明确要求，即时展示与其冲突时以后者为准；webhook 复用 Bearer 认证而非独立 webhook token（M1 token 体系已含 scopes，独立 token 是重复建设）。
- M1/M2 计划与修订均已合入 main（当前 HEAD `d299505`），本计划基于 main。
