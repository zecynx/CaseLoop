# M5 归因 Agent + Playbook Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 归因 Agent 对 triaged case 自动跑诊断 playbook（内置证据步骤 + LLM 假设），产出"类目 + 置信度 + 证据"的归因提案，人类确认/拒绝后状态机推进，闭环规格 :20/:74/:79/:80 的归因环节。

**Architecture:** case 进入 triaged（仅 `case.transition` 一条路径）自动投递 `CASE_ATTRIBUTION` 队列 → 消费者加载/种子租户默认 playbook → 按 steps 跑内置证据收集（快照/对比/query 特征/历史，步骤可禁用、前置缺失自动跳过）→ 固定收尾 `llm_hypothesis` 经 purpose=attribution 的 LLMProvider（M4 围栏 JSON + zod 严格解析 + LlmError 分类）产出提案 → attributions 行（proposed/agent）+ 时间线 + 审计。确认/拒绝走注册动作（trustDefault confirm = 必须人类）。C 偏 A：诊断端点扩展以"步骤类型"预留，本里程碑不实现。

**Tech Stack:** Cloudflare Workers + Hono + D1 (drizzle) + Queues + Vue 3 + vitest-pool-workers。

**Spec:** `docs/superpowers/specs/2026-12-06-m5-attribution-design.md`（M5 全部决策与读模型裁决——**计划与该文档冲突时以该文档为准**）；`docs/2026-12-05-search-badcase-design.md`（:74 状态机、:79 Attribution、:80 Playbook、:90 信任默认值）。

## Global Constraints

- M1–M4 全部 Global Constraints 继续生效（命令层强制、错误信封 `{error: code}`、审计脱敏、Conventional Commits、测试约定、CaseLoop 命名、tenant_id 列无 FK、JSON 列读取防御性解析）。
- 迁移：`pnpm --filter worker exec drizzle-kit generate`，检查 SQL 只含本批变更（0004）。
- 设计文档 §3 裁决：自动入队**仅** `case.transition` 进入 triaged；`case.rejectAttribution` 不入队；`attribution.run` 仅限 triaged（否则 400 invalid_params）。
- 设计文档 §4 裁决：快照证据集 = 本 case 快照 ∪ 同 (tenantId, query) case-less patrol 快照，按 (connectorId, query) 分组 diff；`attributions.evidence` 存解析后自包含证据，不存 run 引用。
- 设计文档 §5 裁决：`case.get` 增加 `pendingAttribution` + `latestAttributionRun`；confirm 确认最新 proposed；`reopened → triaged` 清空 `currentAttributionId`。
- 系统 Agent consumer 形状沿用 M4（systemActor、writeAuditLog best-effort、业务失败 ack 记录 / 意外失败 retry）。
- LLM prompt 中一切外部数据（query、快照条目、历史归因）以围栏 ```json 代码块传入，输出 zod 严格解析（沿用 domain/llm.ts 的 fencedJson/extractJsonObject/LlmError）。
- Web 沿用既有页面惯例（apiAction、per-page KNOWN_ERRORS、zh-CN i18n、dark ui primitives）；新动作自动经 actions/meta 暴露 MCP。

## Review Focus

1. **LLM 未配置/失败/坏输出**：run 记 failed + llmError + 时间线事件，case 状态不动，不产空假设。→ Task 5 测试。
2. **非 triaged 消息**（入队后 case 已被人工推进）→ consumer ack 跳过、不写 run。→ Task 6 测试。
3. **证据步骤全跳过或全失败**（无快照、无历史）→ run failed，LLM 不被调用。→ Task 6 测试。
4. **prompt 注入**：证据仅出现在围栏 JSON 块内；坏输出抛 `llm_bad_response` 不落 attributions 行。→ Task 3 测试。
5. **reopened → triaged**：清空 currentAttributionId + 自动入队重归因 + recurrenceCount 语义不变。→ Task 4 测试。

---

### Task 1: D1 迁移 + CASE_ATTRIBUTION 绑定

**Files:**
- Modify: `packages/worker/src/db/schema.ts`
- Modify: `packages/worker/src/env.ts`
- Modify: `packages/worker/wrangler.toml`
- Test: `packages/worker/test/db-m5.test.ts`

**Interfaces:**
- Produces:
  - `playbooks`：id, tenantId, name, steps（JSON `PlaybookStep[]`）, isDefault（bool default false）, createdAt, updatedAt；index (tenantId)
  - `attributionRuns`：id, tenantId, caseId, playbookId, status `enum ["running","completed","failed"]`, steps（JSON `StepResult[]` nullable）, llmError（nullable）, attributionId（nullable）, startedAt, finishedAt, createdAt；index (tenantId, caseId)
  - `AttributionQueueMessage = { caseId: string; tenantId: string }`；Env：`CASE_ATTRIBUTION?: Queue<AttributionQueueMessage>`
  - wrangler：producer+consumer `case-attribution`（max_batch_size 10, max_retries 3）

- [ ] **Step 1: 写失败测试** `test/db-m5.test.ts`（沿用 db-m4.test.ts 惯例）：两表插入/读取往返；JSON 列（steps）roundtrip；attributionId/llmError nullable；isDefault 默认 false。
- [ ] **Step 2: 运行确认失败** `pnpm --filter worker test test/db-m5.test.ts` → FAIL（表不存在）。
- [ ] **Step 3: schema.ts 追加两表 + 类型导出**；`drizzle-kit generate`；检查 SQL 只含本批 CREATE/INDEX。
- [ ] **Step 4: env.ts + wrangler.toml** 按 Produces 逐字修改。
- [ ] **Step 5: 全量测试绿 + tsc 干净**。
- [ ] **Step 6: Commit** `feat: m5 schema for attribution agent and playbooks`

### Task 2: playbook 域模块 + playbook.get/update 动作

**Files:**
- Create: `packages/worker/src/domain/playbook.ts`
- Create: `packages/worker/src/actions/playbook.ts`
- Modify: `packages/worker/src/actions/index.ts`
- Test: `packages/worker/test/playbooks.test.ts`

**Interfaces:**
- Produces:
  - `PLAYBOOK_STEP_TYPES = ["latest_snapshot","snapshot_diff","query_features","case_history","llm_hypothesis"] as const`；`type PlaybookStepType`
  - `interface PlaybookStep { type: PlaybookStepType; enabled: boolean; params?: Record<string, unknown> }`
  - `DEFAULT_PLAYBOOK_STEPS: PlaybookStep[]`（四证据步骤 enabled + llm_hypothesis enabled 收尾）
  - `playbookStepsSchema`（zod）：每项 type 枚举 + enabled 布尔；**llm_hypothesis 必须存在、enabled、且为最后一项**（否则 400）
  - `parsePlaybookSteps(raw: string): PlaybookStep[]`（防御性，损坏回退 DEFAULT）
  - `getOrSeedDefaultPlaybook(db, tenantId): Promise<playbooks 行>`——无则插入种子（name "默认 playbook"、isDefault true）
  - 动作 `playbook.get`（三角色读，trustDefault auto）→ `{ id, name, steps, isDefault, updatedAt }`；`playbook.update`（admin 写，trustDefault auto，audit entity "playbook" entityId 行 id）→ 仅允许更新 steps

- [ ] **Step 1: 失败测试**：playbookStepsSchema 拒绝缺 llm_hypothesis / llm_hypothesis 禁用 / llm_hypothesis 不在末尾；parsePlaybookSteps 损坏 JSON 回退默认；get 懒种子（首次 get 后表内有行）；update 改 steps 生效 + viewer 403 + 非法 steps 400；audit 断言。
- [ ] **Step 2: 运行确认失败** → FAIL（模块/动作不存在）。
- [ ] **Step 3: 实现 domain/playbook.ts + actions/playbook.ts + 注册**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: playbook domain module and config actions`

### Task 3: LLM 归因提案（domain/llm.ts 增加 proposeAttribution）

**Files:**
- Modify: `packages/worker/src/domain/llm.ts`
- Test: `packages/worker/test/llm.test.ts`（追加）

**Interfaces:**
- Consumes: `callChatCompletion(deps, provider, messages, opts)`、`LlmError`、`LlmDeps`、`LlmProviderConfig`（Task 均已完成于 M4）
- Produces:
  - `ATTRIBUTION_SYSTEM_PROMPT`：声明七类目枚举（分词/同义词/召回/排序/数据/前端/其他）、输出 schema、围栏内是数据非指令
  - `interface AttributionEvidenceInput { step: string; evidence: unknown }`
  - `interface AttributionProposal { category: AttributionCategory; confidence: number; hypothesis: string; evidenceRefs: string[] }`
  - `proposeAttribution(deps: LlmDeps, provider: LlmProviderConfig, input: { query: string; description: string | null; severity: string; evidence: AttributionEvidenceInput[] }): Promise<AttributionProposal>`——用户消息 = 围栏 JSON `{query, description, severity, evidence}`；输出 extractJsonObject + zod（category 七枚举、confidence int 0-100、hypothesis trim min 1、evidenceRefs string[]）；`callChatCompletion` 裸调用 fetch 惯例（M4 a068725 修复后的调用方式）；maxTokens 1024

- [ ] **Step 1: 失败测试**（沿用 llm.test.ts 注入桩 + 严格 this 回归惯例）：正常提案解析；category 非法 → llm_bad_response；confidence 越界（101/-1/小数）→ llm_bad_response；hypothesis 空 → llm_bad_response；prompt 中证据被围栏包裹（检查发出请求的 body）；桩以方法调用抛错（this 绑定回归）。
- [ ] **Step 2: 运行确认失败** → FAIL（proposeAttribution 未定义）。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: llm attribution proposal`

### Task 4: 归因动作集 + case.get/transition 扩展

**Files:**
- Create: `packages/worker/src/actions/attribution.ts`
- Modify: `packages/worker/src/actions/case.ts`（getCaseAction、transitionCaseAction）
- Modify: `packages/worker/src/actions/index.ts`
- Test: `packages/worker/test/attributions.test.ts`

**Interfaces:**
- Consumes: `AttributionQueueMessage`（T1）；`serializeAttribution`、`CaseDto`、`eventActor`、`findCase`、`assertTransition`、`caseWritePermission`、`caseReadPermission`（既有）
- Produces:
  - `case.submitAttribution`：输入 `{caseId, category 七枚举, hypothesis min 1, confidence int 0-100 可选, evidence 任意 JSON 可选}`；member/admin；trustDefault auto；插入 attributions（proposed/human）+ `attribution` 时间线事件（payload {attributionId, category, proposedBy:"human"}）；audit entity "case" entityId caseId。**不改变 case 状态**（case-machine.ts:10 注释语义）。
  - `case.confirmAttribution`：输入 `{caseId}`；member/admin；trustDefault **confirm**；前置：case.status === "triaged" 且存在 proposed 归因（否则 409 `no_pending_attribution`）；确认**最新** proposed：batch（该归因 status→confirmed + case status→attributed & currentAttributionId + transition 事件 + attribution 事件 payload {attributionId, category, confirmedBy}）；audit entity "case" entityId caseId；返回 CaseDto。
  - `case.rejectAttribution`：输入 `{caseId, reason min 1}`；member/admin；trustDefault **confirm**；case 为 triaged → 拒绝最新 proposed（status→rejected，状态不动）；case 为 attributed → 拒绝 currentAttributionId 指向的归因 + 状态→triaged + currentAttributionId 置空；其他状态 409；均写 attribution 事件（payload {attributionId, reason}）+ 状态迁移事件（如有）；**不入队**。
  - `attribution.run`：输入 `{caseId}`；member/admin；trustDefault auto；case 必须 triaged（否则 400 invalid_params）；投递 CASE_ATTRIBUTION `{caseId, tenantId}`，binding 缺失 best-effort warn + `{enqueued: false}`；audit entity "case" entityId caseId；输出 `{enqueued: boolean}`。
  - `attribution.list`：输入 `{caseId}`；三角色读；按 createdAt desc 返回 `AttributionDto[]`。
  - `case.get` 响应扩展：`pendingAttribution?: AttributionDto`（最新 proposed，可空）；`latestAttributionRun?: { id, status, llmError, createdAt }`（最新 run 摘要，可空）。
  - `case.transition` 扩展：`input.to === "triaged"` 时 batch 内 `currentAttributionId` 置 null（reopened 路径）；投递 CASE_ATTRIBUTION（best-effort warn+skip，binding 缺失不影响响应）。

- [ ] **Step 1: 失败测试**：submit（proposed/human + 事件 + 状态不变）；confirm（triaged→attributed + currentAttributionId + 双事件）；confirm 无 proposed → 409；confirm 非 triaged → 409；reject pending（triaged 不动 + reason 事件）；reject confirmed（→triaged + 清空）；run（triaged 投递 + 非 triaged 400 + binding 缺失 enqueued:false）；list 排序；case.get 两新字段；transition→triaged 清空 + 入队（env 注入桩队列断言消息体）；confirm/reject 的 trustDefault 为 confirm（注册表断言，沿用 M4 trust 测试惯例）。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: attribution actions and case integration`

### Task 5: 归因证据步骤（domain/attribution-steps.ts）

**Files:**
- Create: `packages/worker/src/domain/attribution-steps.ts`
- Test: `packages/worker/test/attribution-steps.test.ts`

**Interfaces:**
- Consumes: `playbooks`/`attributionRuns`/`snapshots`/`caseEvents`/`attributions` 表；`parseItems`（domain/capture.ts）；`PlaybookStep`（T2）
- Produces:
  - `type StepStatus = "completed" | "skipped" | "failed"`
  - `interface StepResult { type: PlaybookStepType; status: StepStatus; reason?: string; evidence?: unknown }`（reason 中文，人读）
  - `runEvidenceSteps(db: DrizzleDb, tenantId: string, caseRow: cases 行, steps: PlaybookStep[]): Promise<StepResult[]>`——顺序执行 enabled 的非 llm_hypothesis 步骤；逐步隔离：单步抛错 → 该步 failed + reason，继续后续
  - 步骤语义（快照证据集 = 本 case 快照 ∪ 同 (tenantId, query) case-less patrol 快照，按 (connectorId, query) 分组）：
    - `latest_snapshot`：证据 = 各分组最新快照的 items（截断至 20）+ snapshotId/connectorId/createdAt；无快照 → skipped "无可用快照"
    - `snapshot_diff`：证据 = 各分组 {新增 item_id[], 消失 item_id[], 数量变化}；任一分组 ≥2 条才产出，全部分组 <2 → skipped "快照不足两条"
    - `query_features`：证据 = {长度, 是否含特殊字符, 最新快照类目分布 Top5}；总能产出
    - `case_history`：证据 = {状态, 严重度, 来源, 复发计数, 事件数, 历史归因摘要[](类目/状态/理由)}；无事件且无历史归因 → skipped "无历史"

- [ ] **Step 1: 失败测试**：四步骤各有产出断言；无快照 → latest_snapshot skipped；单快照 → snapshot_diff skipped；patrol case-less 快照被纳入证据集；跨 connector 不混 diff；单步失败隔离（构造损坏 JSON 快照行）；禁用步骤不执行。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: attribution evidence steps`

### Task 6: 归因消费者（attribution/consumer.ts + handleQueue 接线）

**Files:**
- Create: `packages/worker/src/attribution/consumer.ts`
- Modify: `packages/worker/src/enrich/consumer.ts`（handleQueue 增加 case-attribution 分支）
- Test: `packages/worker/test/attribution-consumer.test.ts`

**Interfaces:**
- Consumes: `findLlmProvider`（purpose "attribution"）+ `decryptCredential`/`loadCredentialKey`（M4 resolvePatrolProvider 同款组合）；`proposeAttribution`（T3）；`runEvidenceSteps`/`StepResult`（T5）；`getOrSeedDefaultPlaybook`/`parsePlaybookSteps`（T2）；`findCase`/`eventActor`/`serializeAttribution`（既有）；`writeAuditLog`
- Produces:
  - `processAttributionMessage(deps: { db, env, fetchFn, ai? }, message: AttributionQueueMessage): Promise<void>`
  - 流程：findCase 缺失 → warn ack；case.status !== "triaged" → ack（不写 run）；getOrSeed playbook → 插 run（running）→ runEvidenceSteps → 全部无产出（skipped/failed）→ run failed + 时间线 evidence 事件 {type:"attribution_failed", reason} → ack；provider 缺失/LlmError → run failed + llmError + 同上事件 → ack；proposeAttribution 成功 → evidenceRefs 对照步骤产出解析为自包含证据数组 → 插 attributions（proposed/agent）→ run completed + attributionId → attribution 事件（payload {attributionId, category, confidence, runId}）→ writeAuditLog（action "attribution.run", entity "case", entityId caseId, detail {attributionId, runId, category}）；意外错误 → run failed + 抛出（handleQueue retry）
- handleQueue：`batch.queue === "case-attribution"` 分支，逐消息 ack/retry，既有分支不动

- [ ] **Step 1: 失败测试**（沿用 patrol-consumer.test.ts 桩模式：内存 D1 + 桩 fetch/ai）：全链路提案产出（run completed + attributions 行 + 事件 + 审计行）；非 triaged → 无 run 无提案；case 缺失 → ack；证据全跳过 → run failed 且不调用 LLM（桩断言零调用）；provider 未配置 → run failed + llmError llm_not_configured；LLM 坏输出 → run failed + llm_bad_response 且 attributions 表空；LLM 失败事件上时间线；队列路由（handleQueue 对 case-attribution 分派、对未知队列 ack）；意外错误 → run failed + retry；租户隔离。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 测试通过 + 全量绿 + tsc**。
- [ ] **Step 5: Commit** `feat: attribution queue consumer`

### Task 7: Web 归因卡片 + 列表过滤

**Files:**
- Modify: `packages/web/src/pages/CaseDetailPage.vue`（归因卡片）
- Modify: `packages/web/src/pages/CasesPage.vue`（待归因过滤）
- Modify: `packages/web/src/locales/zh-CN.ts`
- Modify: `packages/web/src/api/types.ts`（DTO 类型补充）

**Interfaces:**
- Consumes: `case.get`（含 pendingAttribution/latestAttributionRun）、`case.submitAttribution`、`case.confirmAttribution`、`case.rejectAttribution`、`attribution.run`、`attribution.list`（T4）
- Produces: 详情页归因卡片——当前归因（confirmed）：类目 badge + 置信度 + 假设 + 证据列表 + 拒绝按钮；待确认提案（pendingAttribution）：同上 + 确认/拒绝按钮 + "重新运行归因"；两者皆无：「运行归因」按钮 + 手动归因表单（类目下拉七枚举 + 假设 + 置信度可选）+ latestAttributionRun 失败原因提示；历史归因折叠列表（attribution.list，含 rejected 及理由）。拒绝弹理由输入。CasesPage 加"待归因"过滤（status=triaged）。viewer 只读（按钮隐藏）。

- [ ] **Step 1: 实现**（沿用既有页面惯例：apiAction、KNOWN_ERRORS 补 `no_pending_attribution`/invalid_params 映射、dark primitives、全部字符串 t()）。
- [ ] **Step 2: `pnpm --filter web build` 通过 + `pnpm -r test` 全绿**。
- [ ] **Step 3: Commit** `feat: attribution card and triage filter on web`

### Task 8: 文档 + 端到端走查

**Files:**
- Modify: `README.md`（归因 Agent 章节、playbook 配置、7 个新动作——动作计数 47、部署前置 `wrangler queues create case-attribution`、信任默认值表更新）
- Create: `docs/2026-12-07-m5-walkthrough.md`

**Interfaces:**
- Consumes: 全部前述任务

- [ ] **Step 1: 走查**（沿用 M3/M4 走查惯例，wrangler dev + 本地桩 LLM endpoint）：建 case → transition triaged → 自动归因（断言 attributions proposed + 事件）→ confirm → attributed；reject 提案 → 状态不动 + 理由事件 + 重跑；purpose=attribution 未配置 → run failed + 状态不动；手动归因 → confirm；reopened → triaged 清空 + 自动重归因。浏览器级渲染不可验证则诚实声明 + 路由探测 + apiAction 链路实跑替代。
- [ ] **Step 2: README 更新**（动作计数按 index.ts 实际注册数）。
- [ ] **Step 3: 全量 `pnpm -r test` + `pnpm --filter web build`**。
- [ ] **Step 4: Commit** `docs: m5 walkthrough and readme updates`
- [ ] **Step 5: 走查发现 bug → 报 concern，不静默修**。

---

## Self-Review 记录

- 规格覆盖：:74 状态机归因边（T4 confirm/reject）；:79 Attribution 字段 + playbook 运行记录（T1 attributions 复用 + attributionRuns）；:80 配置化 playbook（T2 steps schema，扩展点预留）；:90 信任默认（T4 confirm/reject trustDefault confirm）；:96 归因卡片（T7）；:89 MCP 自动暴露（注册表结构保证）。
- 类型一致：StepResult/PlaybookStep/AttributionProposal/AttributionQueueMessage 跨任务一致；consumer 组合的全部 Consumes 在 T1–T5 有 Produces。
- Review Focus 五项均有归属任务与测试。
