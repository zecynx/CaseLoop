# M6 回归验证 + 复发检测 + QueryJudge 互通 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** case 修复后自动重放验证（巡检来源重跑原始规则、人工来源 LLM diff）、巡检再次命中已关闭 case 同类问题时自动 reopen 标记复发、可选驱动 QueryJudge 相关性测评并把指标挂回回归运行，闭环规格 :21–22/:74–76/:81/:90/:103。

**Architecture:** `case.transition → pending_regression` 投递 `CASE_REGRESSION` 队列（与 M5 归因同一模式）→ 消费者解析连接器、抓 regression 快照、按来源分流判定（`domain/regression-rules.ts` 纯函数重放 / `proposeRegressionVerdict` LLM diff）→ failed 时系统 actor 走 `transitionCaseCore` 自动退回 fixing。命中现场（snapshot_id + ruleConfig）在 M4 消费者写入时冻结到 `patrol_hits`。巡检消费者对 closed case 的同类命中路由到 `transitionCaseCore → reopened`。QJ 互通 = 租户级加密配置 + 独立 QJ 客户端 + 回归消费者内的异步轮询轨（delaySeconds 自投递），本地判定从不等待 QJ。

**Tech Stack:** `@caseloop/core`（平台无关领域层）+ Cloudflare Workers + Hono + D1 (drizzle) + Queues + Vue 3 + vitest-pool-workers。

> **A1 后适配（2026-12-07）**：schema/actions/domain/consumers/cron 已在 `packages/core`，worker 只保留 Cloudflare 适配与队列入口。本计划已把路径与端口接口改为 `Database` / `ActionServices` / `PasswordHasher`；业务逻辑一律进 core，worker 不新增兼容 shim（新增测试仍沿用既有 worker/D1 测试设施，通过 `@caseloop/core/*` 直接测 core 模块）。

**Spec:** `docs/superpowers/specs/2026-12-06-m6-regression-design.md`（M6 全部裁决与 spike 结论——**计划与该文档冲突时以该文档为准**）；`docs/2026-12-05-search-badcase-design.md`（:21–22/:74–76 状态机与判定、:81 RegressionRun/QJ 互通、:90 信任默认、:103 M6 范围）。

## Global Constraints

- M1–M5 全部 Global Constraints 继续生效（命令层强制、错误信封 `{error: code}`、审计脱敏、Conventional Commits、测试约定、CaseLoop 命名、tenant_id 列无 FK、JSON 列读取防御性解析）。
- 迁移走 `pnpm --filter @caseloop/core db:generate`（输出 `packages/core/drizzle`），检查 SQL 只含本批变更（预计 0005）。
- 命中现场冻结列（`patrol_hits.snapshot_id` / `rule_config`）由 M4 消费者写入；**重放禁止时间窗启发式**（设计 §命中现场冻结）。
- 消费者的系统 actor 迁移不走 dispatch：`transitionCaseCore` 共用实现 + 消费者侧手动 `writeAuditLog`（M4 先例）。
- `llm_diff` 的 baseline 与 candidate 必须同连接器；`no_connector` / `no_baseline` / `case_moved` / `capture_failed` 都是 run `error`（不是 `failed`）。
- QJ 配置整 JSON 加密（`enc:v1:`），key 缺失 fail-closed 503；token 永不出现在日志/明文响应（`••••` 掩码）。
- QJ 轮询只用 Queue `delaySeconds` 自投递（60s，预算 30 次），不占 cron；QJ 任何故障不得影响本地判定。
- 新增动作自动经 actions/meta 暴露 MCP（无需改 MCP 包）；README 动作计数按注册表实际数量更新（预计 M6 后 49）。
- LLM prompt 外部数据围栏 ```json + zod 严格解析 + LlmError 分类；Web 沿用 apiAction / KNOWN_ERRORS / zh-CN i18n / dark primitives。

## Review Focus

1. **命中现场缺失/损坏**（M6 前的存量 hit 无 snapshot_id/rule_config、patrol_task 已删）：冻结值→现值（记 configDrift）→降级 llm_diff 的取值链必须执行，不得静默用错误基线判 pass/fail。→ Task 2/4/5 测试。
2. **回归期间 case 被人推进或关闭**（stale 消息）：consumer ack，run 记 `error`+`case_moved`，case 状态不动。→ Task 4 测试。
3. **QJ 未配置/不可达/轮询不收敛**：本地 passed/failed 照常落库，qjStatus=failed，消息不无限重投（30 次预算）。→ Task 8 测试。
4. **复发误判**：已关闭 case 被不同规则命中 → 必须新开 case；未关闭 case 命中 → 仍走 M2 dedupe 追加证据；reopen 计数只加一次。→ Task 6 测试。
5. **LLM 故障**（llm_diff 或 llm_low_relevance 重放）：run `error`、case 状态不动、不产空判定；确定性规则已命中时不必调用 LLM。→ Task 5 测试。

---

### Task 1: D1 迁移 + CASE_REGRESSION 绑定

**Files:**
- Modify: `packages/core/src/db/schema.ts`
- Modify: `packages/core/src/queues.ts`、`packages/core/src/runtime/services.ts`
- Modify: `packages/worker/src/env.ts`、`packages/worker/src/adapters/cloudflare/services.ts`
- Modify: `packages/worker/wrangler.toml`
- Test: `packages/worker/test/db-m6.test.ts`

**Interfaces:**
- Produces:
  - `patrolHits` 加两列：`snapshotId`（text nullable）、`ruleConfig`（text nullable，JSON `{ruleConfig, llmThreshold, sampleSize}`）
  - `regressionRuns`（`regression_runs`）：id、tenantId、caseId、status `enum ["running","passed","failed","error"]`、verdictMethod `enum ["rule_replay","llm_diff"]` nullable、baselineSnapshotId nullable、candidateSnapshotId nullable、verdict（JSON text）nullable、reason（text）nullable、qjRoundId nullable、qjStatus `enum ["pending","done","failed"]` nullable、qjMetrics（JSON text）nullable、startedAt、finishedAt nullable、createdAt；index (tenantId, caseId)
  - `qjIntegrations`（`qj_integrations`）：tenantId（pk）、config（text，enc:v1 加密 JSON）、createdAt、updatedAt
  - `RegressionQueueMessage = { caseId: string; tenantId: string; runId?: string; qjPoll?: boolean; qjPollAttempts?: number }`（`core/src/queues.ts`）；`ActionServices.regressionQueue?: JobQueue<RegressionQueueMessage>`；worker `Env`：`CASE_REGRESSION?: Queue<RegressionQueueMessage>`，`actionServices` 映射到 `regressionQueue`
  - wrangler：producer+consumer `case-regression`（max_batch_size 10, max_retries 3）

- [ ] **Step 1: 写失败测试** `test/db-m6.test.ts`（沿用 db-m5.test.ts 惯例）：regression_runs 插入/读取往返（可空列 null）；qj_integrations config 往返；patrol_hits 两新列可写可读。
- [ ] **Step 2: 运行确认失败** `pnpm --filter worker test test/db-m6.test.ts` → FAIL（表/列不存在）。
- [ ] **Step 3: schema.ts 追加两表 + 两列 + 类型导出**；`pnpm --filter @caseloop/core db:generate`；检查 `packages/core/drizzle/0005_*.sql` 只含 CREATE/ALTER/INDEX 本批变更。
- [ ] **Step 4: env.ts + wrangler.toml** 按 Produces 逐字修改。
- [ ] **Step 5: 全量测试绿 + tsc 干净**。
- [ ] **Step 6: Commit** `feat: m6 schema for regression runs and qj integration`

### Task 2: 命中现场冻结 + 规则重放域模块

**Files:**
- Modify: `packages/core/src/patrol/consumer.ts`（hit insert 两字段）
- Create: `packages/core/src/domain/regression-rules.ts`
- Test: `packages/worker/test/regression-rules.test.ts`（新建）、`test/patrol-consumer.test.ts`（追加断言）

**Interfaces:**
- Consumes: `evaluateRules`/`PatrolRuleConfig`/`RuleHit`（domain/patrol-rules.ts）；`parseItems`/`NormalizedItem`；`patrolHits` 新列（T1）
- Produces:
  - `interface FrozenRuleConfig { ruleConfig: PatrolRuleConfig; llmThreshold: number; sampleSize: number }`
  - `parseFrozenRuleConfig(raw: string | null): FrozenRuleConfig | null`——损坏/缺失返回 null；`llmThreshold`/`sampleSize` 缺失时回落 2/10
  - `replayPatrolRules(input: { candidate: NormalizedItem[]; baseline: NormalizedItem[] | null; rules: string[]; config: PatrolRuleConfig }): RuleHit[]`——`evaluateRules` 结果按 `rules` 过滤；`baseline === null` 沿 evaluateRules 的 first-run 语义（compare count-drop 跳过、zero_results 仍判）
  - patrol consumer：hit 行 insert 时写 `snapshotId: snapshot.id`、`ruleConfig: JSON.stringify({ ruleConfig, llmThreshold: task.llmThreshold, sampleSize: task.sampleSize })`

- [ ] **Step 1: 失败测试**：parseFrozenRuleConfig 往返/损坏→null/缺字段回落；replay 只返回请求规则、baseline null 语义、四规则各一断言；patrol-consumer 测试追加"hit 行带 snapshotId 与冻结 ruleConfig（值等于 task 配置）"断言。
- [ ] **Step 2: 运行确认失败** → FAIL。
- [ ] **Step 3: 实现模块 + consumer 两字段**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: freeze patrol hit evidence and add regression rule replay`

### Task 3: transitionCaseCore 抽取 + 回归动作集 + case.get 扩展

**Files:**
- Modify: `packages/core/src/actions/case.ts`（抽 core、transition handler 委托、`pending_regression` 入队、case.get）
- Create: `packages/core/src/actions/regression.ts`
- Modify: `packages/core/src/actions/index.ts`
- Test: `packages/worker/test/regressions.test.ts`（新建）、`test/cases.test.ts`（追加 case.get 断言）

**Interfaces:**
- Consumes: `TransitionQueueMessage` 不适用；`RegressionQueueMessage`（T1）；`findCase`/`serializeCase`/`eventActor`/`assertTransition`/`InvalidTransition`/`caseWritePermission`/`caseReadPermission`/`enqueueAttribution`（既有）
- Produces:
  - `transitionCaseCore(deps: { db: Database; services: ActionServices }, actor: Actor, id: string, to: CaseStatus): Promise<CaseDto>`——行为与现 handler 完全一致（404/409、复发计数、triaged 清归因、batch 状态+transition 事件），外加：`to === "pending_regression"` 时 `startRegressionRunCore` 建 run 行并投递（binding 缺失/发送失败 console.error + 返回照常，run 留 running）；`to === "triaged"` 的归因入队逻辑移入 core。**不写审计**（dispatch 职责不变）
  - `startRegressionRunCore(deps, tenantId: string, caseId: string): Promise<{ runId: string; enqueued: boolean }>`——插入 regressionRuns（status running、startedAt now、verdictMethod null）+ 投递 `{caseId, tenantId, runId}`；binding 缺失/失败 → warn、enqueued false（run 行保留，供人工重跑）
  - 动作 `regression.run`：输入 `{caseId}`；member/admin；trustDefault `auto`；case 必须 `pending_regression`（否则 400 `invalid_params`）；新建 run + 投递（binding 缺失 enqueued:false）；audit entity "case" entityId caseId；输出 `{runId, enqueued}`
  - `serializeRegressionRun(row: typeof regressionRuns.$inferSelect): RegressionRunDto`——**导出**供 T4/T8 复用；`RegressionRunDto` 字段：id、status、verdictMethod、verdict（防御性解析 JSON）、reason、qjStatus、qjMetrics（防御性解析）、startedAt、finishedAt、createdAt
  - 动作 `regression.list`：输入 `{caseId}`；三角色读；createdAt desc 返回 `RegressionRunDto[]`
  - `case.get` 响应扩展：`latestRegressionRun?: { id, status, verdictMethod, reason, qjStatus, createdAt } | null`
  - 注册表新增 2 个动作（scope 语法沿用 camelCase 命名空间，无需改 parser）

- [ ] **Step 1: 失败测试**：transition→pending_regression 建 run + 投递 `{caseId, tenantId, runId}`（fake queue 断言）；binding 缺失仍 200 且 run 行存在；regression.run 非 pending_regression → 400；run 成功建行 + 投递；list 排序与可空字段；case.get latestRegressionRun（有 run / 无 run 均断言）；transition core 既有行为回归（triaged 清归因 + 归因入队，复用 M5 断言）。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（core 抽取是纯移动；handler 变薄）。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: regression actions and transition core extraction`

### Task 4: 回归消费者主路径（规则重放判定 + 错误分类 + failed→fixing）

**Files:**
- Create: `packages/core/src/regression/consumer.ts`
- Modify: `packages/worker/src/enrich/consumer.ts`（handleQueue 增加 case-regression 分支）
- Test: `packages/worker/test/regression-consumer.test.ts`

**Interfaces:**
- Consumes: `findCase`、`transitionCaseCore`（T3）、`startRegressionRunCore` 消息形状（T1）、`captureSnapshotCore`/`parseItems`/`SnapshotDto`、`replayPatrolRules`/`parseFrozenRuleConfig`（T2）、`findLlmProvider`+`loadCredentialKey`/`decryptCredential`（M4 resolvePatrolProvider 同款）、`judgeRelevance`、`writeAuditLog`、`caseEvents`/`snapshots`/`patrolHits`/`patrolTasks`/`searchConnectors`/`regressionRuns`
- Produces:
  - `processRegressionMessage(deps: { db: Database; services: ActionServices; fetchFn: typeof fetch }, message: RegressionQueueMessage): Promise<void>`（AI 走 `services.ai`）
  - `serializeRegressionRun(row): RegressionRunDto`（供 T3 list 复用——T3 实现时先内联，T4 抽出共用；或 T3 直接 export 供 T4 cron）→ 本计划规定：T3 在 `actions/regression.ts` 定义并导出 `serializeRegressionRun`，T4 导入
  - `systemActor(tenantId): Actor`（本地函数，M4 先例）
  - 流程（不含 QJ 轨，T8 追加）：
    1. `findCase` 缺失 → warn ack；run（message.runId）缺失 → warn ack
    2. case.status !== "pending_regression" → run `error` + reason `case_moved` + 时间线 evidence `{type:"regression_error", runId, reason}` → ack
    3. 最新 patrol_hit（caseId 匹配，createdAt desc）存在 → 尝试 rule_replay；否则 llm_diff（T5 前先判 `error`+`no_baseline`/`llm_not_configured`，T5 补齐）
    4. 连接器解析（方式按 verdictMethod）：rule_replay → `patrolTasks.connectorId`（hit.taskId）→ baseline `connectorId` → 租户首个（createdAt asc）→ 无 `error`+`no_connector`；llm_diff → baseline 同源 → 租户首个（无 baseline 时直接 `error`+`no_baseline`，不抓快照）
    5. `captureSnapshotCore`（trigger "regression"、caseId）→ candidate；抛错 → run `error`+`capture_failed`+事件 → ack
    6. 重放基线：hit.snapshotId → 快照行；否则时间线 evidence payload 的 snapshotId；否则 null（降级语义：zero_results 可判、其余 hit 规则不可判 → 若仅有不可判规则则降级 llm_diff 记 `degraded:true`）。冻结配置：hit.ruleConfig → task 现值（记 `configDrift:true`）→ task 已删且无冻结 → 降级 llm_diff（`degraded:true`）
    7. 判定：rules 含 `llm_low_relevance` 且确定性规则零命中 → 解析 patrol provider（缺失/失败 → run `error`+`llm_not_configured`/`llm_bad_response` 等）+ `judgeRelevance`（candidate 前 `sampleSize` 条）平均分对冻结阈值；确定性规则已有命中 → 直接 failed 不调 LLM
    8. verdict JSON（rule_replay）：`{ method:"rule_replay", hits: RuleHit[], baselineSnapshotId, degraded?, configDrift?, llm?: {average, threshold} }`
    9. passed → run passed + finishedAt + evidence `{type:"regression_passed", runId, method}`；failed → run failed + verdict + finishedAt + evidence `{type:"regression_failed", runId, verdict}`，且 case 仍为 pending_regression 时 `transitionCaseCore(system, caseId, "fixing")`（失败只 log）
    10. 意外错误 → run `error` + reason `internal`（尽力而为）+ 抛出（handleQueue retry）
  - handleQueue：`batch.queue === "case-regression"` 分支（逐消息 ack/retry，既有分支不动）

- [ ] **Step 1: 失败测试**（沿用 patrol-consumer.test.ts 桩模式）：四规则 pass/fail 全链路（run + verdict + 事件）；failed 自动回 fixing + transition 事件 + 系统 actor 审计；passed 状态停在 pending_regression；case_moved（消息晚到时 case 已 close）；no_connector / no_baseline / capture_failed 三类 error；存量 hit（无冻结列）走时间线 payload；configDrift 标记；确定性命中不调用 LLM（桩零调用）；handleQueue 路由与未知队列 ack；租户隔离。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: regression consumer with rule replay verdict`

### Task 5: LLM diff 判定 + regression LLM purpose

**Files:**
- Modify: `packages/core/src/db/schema.ts`（LlmPurpose 加 "regression"）
- Modify: `packages/core/src/actions/llm-provider.ts`（LLM_PURPOSES）
- Modify: `packages/core/src/domain/llm.ts`（`REGRESSION_SYSTEM_PROMPT` + `proposeRegressionVerdict`）
- Modify: `packages/core/src/regression/consumer.ts`（llm_diff 路径 + 降级路径补完）
- Test: `packages/worker/test/llm.test.ts`（追加）、`test/regression-consumer.test.ts`（追加）、`test/llm-providers.test.ts`（追加 purpose）
- Modify: `packages/web/src/api/types.ts`（LlmPurpose 联合）、`packages/web/src/locales/zh-CN.ts`（purposes 文案）——仅类型/文案，无 UI 交互变化

**Interfaces:**
- Consumes: `callChatCompletion`/`fencedJson`/`extractJsonObject`/`LlmError`/`LlmDeps`/`LlmProviderConfig`；candidate `diffSummary`（capture 自动产出，同 case+connector 上一快照）
- Produces:
  - `REGRESSION_SYSTEM_PROMPT`：判定 case 描述的坏问题是否已修复；输入含 query/description/severity + 前后 top-k；只输出 `{"passed": boolean, "confidence": 0-100 整数, "reasoning": "一句话中文理由"}`
  - `interface RegressionVerdict { passed: boolean; confidence: number; reasoning: string }`
  - `proposeRegressionVerdict(deps: LlmDeps, provider: LlmProviderConfig, input: { query: string; description: string | null; severity: string; before: { items: { title: string; category: string }[]; diffSummary: unknown }; after: same }): Promise<RegressionVerdict>`——围栏 JSON、zod strict、maxTokens 512、bad output → `llm_bad_response`
  - consumer llm_diff：解析 provider（purpose "regression"；缺失 → error `llm_not_configured`）；成功 → verdict `{method:"llm_diff", passed, confidence, reasoning, baselineSnapshotId, candidateSnapshotId}`；`LlmError` → run `error` + 对应 code + 事件
  - 降级路径：rule_replay 不可判（基线/配置缺失）→ 以 llm_diff 结果落库并记 `degraded: true`（verdict 保留 `degradedReason`）

- [ ] **Step 1: 失败测试**：llm.test 追加正常/坏输出/越界/围栏断言（沿用 M5 模式）；consumer 追加：人工 case 全链路 llm_diff pass/fail；llm 未配置/坏输出 → error 且状态不动；巡检 case 基线缺失 → degraded llm_diff；llm-provider 测试接受 purpose "regression"。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc + `pnpm --filter web build`**。
- [ ] **Step 5: Commit** `feat: llm diff regression verdict`

### Task 6: 复发检测（巡检命中已关闭 case → reopen）

**Files:**
- Modify: `packages/core/src/patrol/consumer.ts`
- Test: `packages/worker/test/patrol-consumer.test.ts`（追加）

**Interfaces:**
- Consumes: `transitionCaseCore`（T3）、`cases`/`patrolHits` 表、现有 `patrolOpenCaseCore`/`createCaseCore`
- Produces（patrol consumer 每 query 命中后、开 case 前的新分支）：
  - 查同租户 + query 精确 + `status === "closed"` 的 case（多条取 `updatedAt` desc 第一条）
  - 同类判定：该 case 存在历史 patrol_hits → 本次命中任一 `rule` ∈ 历史 rule 集合 → 同类；无历史 patrol_hits → 同类。不同规则 → 走现有 `patrolOpenCaseCore` 新开
  - reopen：`transitionCaseCore(system, caseId, "reopened")`（复发计数由 core 处理）→ 时间线 evidence `{patrol:true, hits, snapshotId, recurrence:true}` → 本次 hit 行 `caseId` 回填 → `writeAuditLog`（action "patrol.reopenCase", entity "case", detail {runId, hitCount}）→ `stats.reopened += 1`（RunStats 加 `reopened: number`，初始 0）
  - 该分支**不受** openCase trust 影响（自动复发标记按设计 :22）；未关闭 case 的命中完全走现有路径（dedupe 不变）

- [ ] **Step 1: 失败测试**：closed 同规则 → reopened + recurrenceCount+1 + hit 关联 + 事件 + stats.reopened；closed 不同规则 → 新 case 且 closed case 不动；closed 无巡检来源（人工建） → reopen；未关闭 case → dedupe 行为不变；reopen 后下一次命中 → 正常 dedupe（不重复 reopen）。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: patrol recurrence detection reopens closed cases`

### Task 7: QueryJudge 客户端 + qjsIntegration 动作

**Files:**
- Create: `packages/core/src/qj/client.ts`
- Create: `packages/core/src/actions/qj-integration.ts`
- Modify: `packages/core/src/actions/index.ts`
- Test: `packages/worker/test/qj-client.test.ts`、`test/qj-integration.test.ts`

**Interfaces:**
- Consumes: `encryptCredential`/`decryptCredential`/`loadCredentialKey`（crypto/credentials.ts，fail-closed 503 惯例同 connector）、`qjIntegrations`（T1）
- Produces:
  - `const QJ_JUDGING_MODES = ["human_llm","llm_panel","llm_cascade"] as const`；`interface QjConfig { baseUrl: string; projectId: string; token: string; judgingMode: (typeof QJ_JUDGING_MODES)[number]; llmConfigIds: string[] }`
  - `qjConfigSchema`（zod）：baseUrl url、projectId/token min 1；human_llm 恰好 1 个 id，panel/cascade 恰好 2 个且互异
  - `class QjError extends Error { status: number; code: string }`
  - `qjRequest(config, method, path, body?): Promise<unknown>`——`${baseUrl}/v1${path}`、Bearer、`AbortSignal.timeout(10_000)`、非 2xx 抛 QjError（尽量读 `{error}`）
  - `qjEnsureQuery(config, query): Promise<void>`（POST /projects/:projectId/queries/import，jsonl 单行 `{text}`，重复幂等）
  - `qjCreateRound(config, name): Promise<string>`（POST /projects/:projectId/rounds，judging `{mode, llm_config_ids}`）
  - `qjImportResults(config, roundId, items: NormalizedItem[], query: string): Promise<void>`（jsonl `{query, product_id, title, rank: index+1, category, price}`）
  - `qjStartRound(config, roundId)`；`qjProgress(config, roundId): Promise<{status: string; percent?: number}>`（GET progress）；`qjMetrics(config, roundId): Promise<unknown>`（GET metrics）
  - 动作：`qjsIntegration.set`（admin；`{baseUrl, projectId, token, judgingMode, llmConfigIds}`；整 JSON encryptCredential 后 upsert tenantId；audit entity "qj_integration"）；`qjsIntegration.get`（admin 读；`{configured, baseUrl?, projectId?, judgingMode?, llmConfigIds?, token:"••••"|""}`，解密失败 503）；`qjsIntegration.delete`（admin；不存在幂等成功）
  - `loadQjConfig(db, services, tenantId): Promise<QjConfig | null>`——供 T8；未配置/key 缺失/解密失败 → null（never throws）

- [ ] **Step 1: 失败测试**：qj-client 用桩 fetch 断言 URL/method/body/jsonl 行形状/超时信号/Bearer；QjError 分类。qj-integration：set→get 往返（token 掩码、密文落库非明文）、set 覆盖更新、delete 幂等、key 缺失 503、human_llm 1 个 id / panel 2 个 / 重复 id 400、viewer 403、audit。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: queryjudge client and integration config actions`

### Task 8: 回归消费者 QJ 轨（建轮/导入/启动/轮询/指标写回）

**Files:**
- Modify: `packages/core/src/regression/consumer.ts`
- Test: `packages/worker/test/qj-track.test.ts`（新建）

**Interfaces:**
- Consumes: `loadQjConfig` + `qj*` 客户端（T7）；`RegressionQueueMessage.qjPoll/qjPollAttempts`（T1）
- Produces:
  - 主路径（本地 verdict 落库且 status ∈ passed/failed 后，best-effort）：loadQjConfig → null 则跳过；否则：`qjEnsureQuery` → `qjCreateRound`（name `CaseLoop {caseId} {runId}`）→ `qjImportResults`（candidate items）→ `qjStartRound` → 更新 run `qjRoundId`、`qjStatus="pending"` → 投递 `{caseId, tenantId, runId, qjPoll:true, qjPollAttempts:1}`（`delaySeconds: 60`）；任一步 QjError/异常 → run `qjStatus="failed"` + evidence `{type:"qj_failed", runId, code}`，不抛出
  - 轮询路径（message.qjPoll）：run 缺失/run.qjStatus !== "pending" → ack；`qjProgress` status 为 `done` → `qjMetrics` → run `qjStatus="done"` + qjMetrics + evidence `{type:"qj_metrics", runId, metrics}`；进度未完成且 attempts < 30 → 重投（attempts+1，delaySeconds 60）；attempts ≥ 30 或 QJ 报错 → `qjStatus="failed"` + 事件
  - QJ 轨永不改变 run.status/case 状态；所有 QJ 失败 ack（不 retry 主消息）

- [ ] **Step 1: 失败测试**：pass 与 fail 两条本地判定都触发 QJ 轨（桩 fetch 断言建轮/导入/启动顺序与消息体）；未配置跳过；QJ 不可达 → qjStatus failed 且 run.status 不变；轮询 done → metrics 写回 + 事件；轮询未完 → 重投（fake queue 断言 delaySeconds 与 attempts+1）；attempts=30 → failed 不再重投；qjPoll 消息在 run 已 done 时 ack 无操作。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: qj track in regression consumer`

### Task 9: Web 回归卡片（CaseDetailPage）

**Files:**
- Modify: `packages/web/src/pages/CaseDetailPage.vue`
- Modify: `packages/web/src/api/types.ts`（RegressionRunDto / LatestRegressionRun）
- Modify: `packages/web/src/locales/zh-CN.ts`

**Interfaces:**
- Consumes: `case.get.latestRegressionRun`、`regression.list`、`regression.run`（T3）
- Produces: 详情页回归卡片——
  - 无 run：状态为 pending_regression 且 member/admin 时显示「运行回归验证」按钮；其他状态显示「进入待回归后可验证」提示
  - 有 run：状态徽标（running/passed/failed/error）、判定方式标签（规则重放/LLM 对比）、passed→「等待人工确认关闭」、failed→「已退回修复」+ 仍命中规则/LLM 理由、error→reason 中文映射（case_moved/no_connector/no_baseline/capture_failed/llm_*）
  - QJ 区（qjStatus 非 null 时）：pending→「QueryJudge 测评进行中」、failed→「QueryJudge 测评失败（不影响本地判定）」、done→NDCG@5/10/20 + Precision@5/MRR@10 摘要（qjMetrics 防御性解析）
  - 「重新运行」按钮（pending_regression 且 member/admin）；viewer 只读
  - KNOWN_ERRORS 补 `invalid_params` 等映射；全部字符串 t()

- [ ] **Step 1: 实现**（沿用归因卡片布局与 dark primitives）。
- [ ] **Step 2: `pnpm --filter web build` 通过 + `pnpm -r test` 全绿**。
- [ ] **Step 3: Commit** `feat: regression card on case detail`

### Task 10: Web QueryJudge 集成设置页

**Files:**
- Create: `packages/web/src/pages/admin/QjIntegrationPage.vue`
- Modify: `packages/web/src/router.ts`（`admin/qj-integration`）
- Modify: `packages/web/src/components/AppLayout.vue`（导航项，admin 可见）
- Modify: `packages/web/src/locales/zh-CN.ts`、`packages/web/src/api/types.ts`（QjIntegration 类型）

**Interfaces:**
- Consumes: `qjsIntegration.get/set/delete`（T7）
- Produces: 表单（baseUrl、projectId、token password 输入——已配置时占位 `••••`、留空不覆盖？**v1 规定**：get 返回掩码，表单留空保存时不改 token（set 的 token 必填——为简化 v1，编辑必须重填 token，UI 明示））；judgingMode 下拉（human_llm/llm_panel/llm_cascade）+ 按模式 1/2 个 llmConfigId 输入；保存/删除；错误映射 503 encryption_not_configured；说明文案「未配置时回归验证仅做本地判定」。

- [ ] **Step 1: 实现**。
- [ ] **Step 2: `pnpm --filter web build` 通过**。
- [ ] **Step 3: Commit** `feat: qj integration settings page`

### Task 11: README + 端到端走查

**Files:**
- Modify: `README.md`（回归/复发/QJ 互通章节；5 个新动作——计数按注册表实际数更新；部署前置 `wrangler queues create case-regression`；迁移 0005；信任默认表确认 regression.run=auto）
- Create: `docs/2026-12-07-m6-walkthrough.md`

**Interfaces:**
- Consumes: 全部前述任务

- [ ] **Step 1: 走查**（沿用 M4/M5 惯例，wrangler dev + 本地桩 LLM/QJ endpoint）：巡检开 case → 修好后 transition pending_regression → 自动回归 run passed → close；回归 failed → 自动回 fixing + 证据；存量 hit 降级；closed case 巡检再命中 → reopen + 复发计数；QJ 配置 → run qjStatus done + 指标；QJ 不可达降级。浏览器级渲染不可验证则诚实声明 + apiAction 链路实跑替代。
- [ ] **Step 2: README 更新**（动作计数按 index.ts 实际注册数）。
- [ ] **Step 3: 全量 `pnpm -r test` + `pnpm --filter web build`**。
- [ ] **Step 4: Commit** `docs: m6 walkthrough and readme updates`
- [ ] **Step 5: 走查发现 bug → 报 concern，不静默修**。

---

## Self-Review 记录

- 规格覆盖：:21（回归 Agent 自动重放）T3/T4/T5；:22（复发自动 reopen）T6；:75（规则化校验 + LLM 辅助）T2/T4/T5；:76（v1 复发判定 query 精确 + 规则特征）T6；:81（RegressionRun + QJ 可选 + 未配置降级）T1/T3/T7/T8；:90（regression_run auto / close confirm）T3；:96（回归结果详情页）T9；:103 spike 已在设计文档完成并记录。
- 类型一致：RegressionQueueMessage/RegressionRunDto/FrozenRuleConfig/QjConfig 跨任务一致；T3 导出 serializeRegressionRun 供 T4 使用；T7 的 loadQjConfig 供 T8。
- Review Focus 五项均有归属任务与测试（1→T2/T4/T5；2→T4；3→T8；4→T6；5→T5）。
- Builder check 四项裁决（命中现场冻结、连接器解析、配置漂移、transitionCore）全部落位（T1/T2/T3/T4）。
