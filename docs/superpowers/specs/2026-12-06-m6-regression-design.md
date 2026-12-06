# M6 设计：回归验证 + 复发检测 + QueryJudge 互通

日期：2026-12-06。状态：待批准。
上游约束：`docs/2026-12-05-search-badcase-design.md`（:74–76 状态机与判定、:81 RegressionRun、:90 信任策略、:103 M6 范围）。

## 意图与为什么

设计 :103 的 M6 范围：**回归验证 + 复发检测 + QueryJudge 互通（可选，以一个 spike 开始）**。
CaseLoop 的核心承诺是"这几个具体的 badcase 修没修好、会不会复发"（设计 :8）。M1–M5 建好了发现→归因链路和状态机骨架（`fixing → pending_regression → closed/fixing` 的边、closed→reopened 的复发计数都已存在），M6 把"验证"与"复发"两块填上，让闭环真正闭合。

## Spike 结论（已完成，2026-12-06）

spike 脚本：tmp 一次性脚本（`m6-spike/spike.mjs`，不留库），对源码启动的 QueryJudge Node server（`packages/server`，tsx，SQLite）全程仅用 **Bearer token** 驱动：

```
register(首用户=tenant_admin) → token.create(session) → project.create
→ queries.import(jsonl ×3) → llm-config.create ×2(mock openai_compatible)
→ round.create(judging=llm_panel) → round.import-results(jsonl 15 pairs)
→ round.start → progress 轮询(2s 间隔, ~4s 收敛) → round.status=done
→ round.metrics?per_query=1 → NDCG/Precision/MRR 全量返回
```

**全链路通过**，30 次 mock LLM 调用，数秒内完成。spike 发现的 API 约束：

1. `llm_panel` / `llm_cascade` 要求**恰好 2 个不同的启用中 llm_config**（否则 400 `invalid_llm_config`）；`human_llm` 1 个；`human` 0 个。两个配置可指向同一 endpoint/model（spike 即如此）。
2. `import-results` 按规范化 hash 匹配**项目 query 库中已存在的 query**；未注册的 query 静默跳过（响应里有 `queries_unmatched` 计数）。驱动方必须先 import query。
3. 文件导入型轮次生命周期：`draft → rating → done`；`progress` 端点给出分类计数 + percent；`metrics` 支持 `per_query`、k 值、gain/weight 参数。
4. token 继承用户角色，tenant_admin token 可做全量操作；token 创建本身仅 session 可用（一次性初始化可由人完成，CaseLoop 侧只需存 token）。
5. 搜索源拉取型轮次（`search_source_id`）与文件导入互斥；CaseLoop 走**文件导入**——我们已有快照数据，不需要 QJ 再抓一次。

**QueryJudge backlog 缺口**（同一 owner，不阻塞 M6）：

- 无轮次完成 webhook/订阅机制 → 驱动方只能轮询（可接受，但值得一个 backlog）。
- `round.create` 无幂等键 → 网络重试可能重复建轮（CaseLoop 侧用"run 上记录 qjRoundId，失败才重建"规避）。
- 无单 LLM 全自动判定模式（llm_panel 强制 2 配置；变通：两个配置指向同一 endpoint）。

## 目标 / 非目标 / 反目标

**目标**

1. case 进入 `pending_regression` 自动触发回归验证：抓新快照，按来源分流判定（下方方案 A），通过/失败留痕。
2. 回归失败自动退回 `fixing` 并记录失败证据（设计 :74）；通过则停在 `pending_regression` 等人类 close（设计 :90，close 默认 confirm）。
3. 巡检再次命中**已关闭** case 的同类问题 → 自动 reopen + 复发标记（设计 :22、:76 v1 判定）。
4. 可选 QueryJudge 互通：配置后回归运行可驱动一轮 QJ 相关性测评，指标作为辅助证据挂回 run；未配置时降级为仅快照对比（设计 :81）。

**非目标**

- QJ 轮次间 baseline 自动对比（`compare` 端点存在，v1 只挂指标，对比留给人在 QJ UI 做）→ backlog。
- 相似度/embedding 复发匹配（设计 :76 明确 backlog）。
- 人工重复上报已关闭 case 的语义变更（见"我的决定"4）。
- QJ 侧搜索源拉取型轮次（CaseLoop 走文件导入）。

**反目标**

- 回归通过自动 close（违反设计 :90 信任默认）。
- 本地判定等待 QJ 结果（QJ 是辅助证据，不能阻塞主判定；QJ 故障不得影响本地判定）。

## 方案选择（已选定 A）

**A. 按来源分流（选定）**：巡检来源 case 重跑原始巡检规则，机器判定；人工/webhook 来源用前后快照 diff + LLM 判定。

- 巡检 hit 的 `rule` 与 `taskId`（→ ruleConfig、llmThreshold）都在 `patrol_hits` 上可回溯；`domain/patrol-rules.ts` 的 `evaluateRules` 是纯函数，天然可重放。确定性最强，且覆盖复发高发区。
- 人工 case 没有结构化失败特征，LLM diff 是诚实的降级路径，与设计 :75"机器评估为主、LLM 可选叠加"一致。

**B. 统一 LLM diff 判定（否决）**：实现最简单，但把设计 :75 明确的主辅关系颠倒了——巡检 case 放弃确定性规则去赌 LLM，得不偿失。

## 设计

### 1. 回归验证

**数据**：新表 `regression_runs`——`id`、`tenantId`（无 FK，惯例）、`caseId`、`status`（`running | passed | failed | error`；`failed` = 判定"没修好"，`error` = 基础设施/LLM 故障，语义沿用 M5）、`verdictMethod`（`rule_replay | llm_diff`）、`baselineSnapshotId`、`candidateSnapshotId`、`verdict`（JSON，见下）、`qjRoundId`（nullable）、`qjStatus`（`pending | done | failed`，nullable）、`qjMetrics`（JSON，nullable）、`startedAt`、`finishedAt`、`createdAt`。

**触发与队列**：新队列 `case-regression`（`RegressionQueueMessage = {caseId, tenantId, runId?}`）。`case.transition → pending_regression` 是唯一自动触发点（照搬 M5"迁移触发 enqueue"模式：dispatch 内建 run 行后 enqueue，send 失败降级为 console.error + 时间线可见 run 处于 running 由人工重跑）。`regression.run` 动作支持手动触发（对 pending_regression 的 case 新建 run）。

**消费者流程**（`regression/consumer.ts`，结构对齐 M4/M5 consumer）：

1. 载 case；若已不在 `pending_regression`（人手动改走），ack 跳过，run 标 `error` + reason `case_moved`。
2. **连接器解析**（builder check 裁决 2，按序）：巡检来源 case 用"最新 patrol_hit 的 taskId → `patrol_tasks.connectorId`"（任务已删则下一步）；`llm_diff` 用 **baseline 快照自己的 connectorId**（保证 diff 同源——enrichment 快照可能来自租户首个连接器，与巡检任务的连接器不是同一系统，混源 diff 无意义）；都没有则租户首个连接器（enrichment 先例）；仍无 → run `error` + reason `no_connector`。
3. 抓 candidate 快照：`captureSnapshotCore`，trigger=`regression`（枚举已预留）。baseline = 该 case 此前最新一条快照；无 baseline 时：规则重放按 `evaluateRules` 的 `previous=null` 语义（zero_results 可判、count_drop 跳过）；`llm_diff` 无法判定 → run `error` + reason `no_baseline`（人仍可手动 close）。
4. 判定（方案 A）：
   - **巡检来源**：取该 case 最新一条 `patrol_hits`。规则重放：
     - `zero_results` / `result_count_drop` / `category_concentration`：纯函数 `evaluateRules(candidate.items, hit时快照.items, 命中时冻结的 ruleConfig)`。
     - `llm_low_relevance`：对 candidate 取样重跑 `judgeRelevance`，平均分 ≥ 命中时冻结的 `llmThreshold` 即通过。
     - 所有命中规则全部不再命中 → passed；任一仍命中 → failed，verdict 记录仍命中的规则与数值。
   - **人工/webhook 来源**（无 patrol_hits）：`llm_diff`——llm.ts 新增 `proposeRegressionVerdict`（输入 case 的 query/description/severity + baseline/candidate 的 diffSummary 与 top-k 对比，输出 `{passed, confidence, reasoning}`，契约对齐 `proposeAttribution`）。
4. **LLM 故障 → run `error`**，case 状态不动，不留空判定（M5 语义）；人可从 UI/MCP 用 `regression.run` 重试。
5. **passed** → run 完结，case 停在 `pending_regression`（close 由人类 confirm，信任默认不变）。**failed** → 消费者内以系统 actor 自动 `case.transition → fixing`，时间线写失败证据（设计 :74）；该自动迁移是 regression 运行的一部分，信任默认 `regression.run = auto`（设计 :90 已列）。

**动作**：`regression.run`（trustDefault `auto`）、`regression.list`（按 caseId/状态过滤）。`case.get` 增加 `latestRegressionRun`。审计沿用现有 dispatch 内 audit 模式。

**UI**：case 详情页加回归卡片：run 状态、判定方式、verdict 摘要（仍命中的规则/LLM 理由）、前后快照对比入口、QJ 指标（配置了互通时）、失败时的"已退回 fixing"提示。状态 chip 已有 `pending_regression`。

### 2. 复发检测

巡检消费者对每条命中按 (tenantId, query 精确) 查 case：

- 命中**已关闭** case 且**同类问题** → 以系统 actor `case.transition → reopened`。closed→reopened 的复发计数与 isRecurrence 标记已存在于 `actions/case.ts:462`，无需改动；patrol_hit 的 caseId 关联该 case，hit 证据写入时间线。
- **同类判定（设计 :76 v1：query 精确 + 规则特征匹配）**：
  - case 有巡检来源（存在原始 patrol_hit）：新命中的 `rule` ∈ 该 case 历史 hit 的 rule 集合 → 同类 → reopen；否则（不同规则=不同问题）→ 走现有 `case.create` 新开 case。
  - case 无巡检来源（人工/webhook 建）：query 精确匹配即视为同类 → reopen（query 精确相同本身就是强信号；reopen 一个台账比新建重复台账便宜）。
- reopen 后自然走现有链路：`reopened → triaged` 清 currentAttributionId + 自动重跑归因（M5 已建）。

### 3. QueryJudge 互通（可选，配置驱动）

**配置**：新表 `qj_integrations`（每租户一行，`tenantId` unique）：整配置 JSON `{baseUrl, projectId, token, judgingMode, llmConfigIds}` **整体 AES-256-GCM 加密存储**（沿用 M1"whole authConfig encrypted"与 M3 连接器模式；未配置 CREDENTIAL_KEY 时写入 fail-closed 503）。

**动作**：`qjsIntegration.set`（admin scope，覆盖式 upsert）、`qjsIntegration.get`（token 掩码返回）、`qjsIntegration.delete`。沿用 `cl_` 动作命名与 scope 语法。

**回归消费者内的 QJ 轨**（本地判定完成后、且集成启用时）：

1. 确保 case query 已进 QJ 项目 query 库（`queries/import`，幂等——重复 import 计 duplicate）。
2. 建轮次：name = `CaseLoop {caseId} {runId}`，judging 取自配置；`import-results` 用 candidate 快照 items 转 jsonl；`start`；`qjRoundId` 写回 run，`qjStatus=pending`。
3. 轮询：消费者利用 Queue `delaySeconds`（60s，上限约 30 次 ≈ 30 分钟）自我重投，只做"查 progress → done 则拉 metrics 写回 `qjMetrics` + `qjStatus=done` + 时间线事件"。超预算 → `qjStatus=failed`。
4. **本地判定不等待 QJ**：run 的 passed/failed 由第 1 节独立得出；QJ 指标是辅助证据（"修这个没把别的搞坏"由人看指标判断，v1 不做自动阈值）。QJ 不可达/报错 → `qjStatus=failed`，不影响本地判定（设计 :81 降级承诺）。

### 命中现场冻结（builder check 裁决 1 + 3）

"重跑**原始**巡检规则"要成立，命中时的快照引用与规则配置必须在 hit 上冻结，而不是运行时回查可变的 `patrol_tasks`：

- `patrol_hits` 新增两列：`snapshot_id`（命中当时的快照）、`rule_config`（JSON `{ruleConfig, llmThreshold}`，命中当时冻结）。M4 消费者 insert hit 时填充；存量行两列为 null。
- 重放取值优先级：`rule_config` 冻结值 → 当前 task 配置（verdict 记 `configDrift: true`）→ task 已删且无冻结 → `llm_diff` 降级（`degraded: true`；`zero_results` 无需配置仍可判）。
- hit 时快照回溯优先级：`patrol_hits.snapshot_id` → 解析 case 时间线 patrol evidence payload（M4 现有写入路径，存量行的唯一来源）→ 失败则同上降级。时间窗启发式**不用**（同 connector+query 多任务时会静默张冠李戴）。

### 系统 actor 的内部迁移（builder check 裁决 4）

`dispatchAction` 拒绝 role=null 的系统 actor，因此消费者的自动迁移（回归失败 `→ fixing`、复发 `closed → reopened`）**不走 dispatch**：从 `case.ts` 抽出 `transitionCaseCore`（动作 handler 与消费者共用同一实现），消费者侧按 M4 先例手动 `writeAuditLog`（系统 actor）。不引入 dispatch 的系统旁路。

### 我的决定（builder 可依据，无需再问）

1. run 状态机用四态 `running/passed/failed/error`，`error` 承载基础设施故障——与 M5 `failed` 单态不同，因为回归有"判定没修好"（failed）与"判定没跑成"（error）两类对消费者语义不同的结局。
2. baseline 快照 = run 开始时 case 的最新既有快照；candidate = 新抓。规则重放的 previous 特殊化为"命中当时的快照"（语义上是"坏"的那条）。
3. QJ 轮询用 Queue delaySeconds 自我重投，不占 cron；失败预算 30 次 × 60s。
4. 人工重复上报已关闭 case 的 query：维持现状（case.create 只去重未关闭 case → 新建），M6 只改巡检通道的复发路由。变更人工通道语义影响面大，留 backlog。
5. reopen 不再触发 enrichment 补全（case 已有快照与历史；复发证据由巡检 hit 提供）。
6. spike 产物（脚本、mock、临时 db）全部留在 tmp，不进仓库；spike 结论以本文档为准。
7. （裁决 1+3）`patrol_hits` 加 `snapshot_id`、`rule_config` 两列冻结命中现场——比对齐"原始规则"承诺便宜，比容忍配置漂移诚实。
8. （裁决 2）连接器解析按"巡检任务连接器 → baseline 同源连接器 → 租户首个"顺序；`no_connector` / `no_baseline` 都是 run `error` 而非 failed。
9. （裁决 4）抽 `transitionCaseCore` + 消费者手动审计，不加 dispatch 系统旁路。

### 部署前置新增

- Queue `case-regression`（+ 既有 `case-enrich`、`case-patrol`、`case-attribution`）。
- 迁移：`regression_runs`、`qj_integrations` 两新表 + `patrol_hits` 加 `snapshot_id`、`rule_config` 两列（drizzle-kit generate）。
- 无新 cron；无新环境变量（CREDENTIAL_KEY 沿用）。

## 测试要点

- 状态机/迁移：→ pending_regression 自动入队；passed 停住；failed 自动回 fixing + 时间线证据；case 被手动挪走则 run error(case_moved)。
- 规则重放：四种 rule 各自的 pass/fail；冻结配置优先、task 漂移记 configDrift、task 删除且无冻结降级 llm_diff；hit 快照回溯不到时 zero_results 可判、其余降级。
- 连接器解析：三级顺序；no_connector / no_baseline → error。
- LLM 故障 → error，case 状态不变。
- 复发：closed + 同 rule → reopen + 计数；closed + 不同 rule → 新建；closed + 无巡检来源 → reopen；open case 命中 → 现有 dedupe 不变。
- QJ：配置加解密往返、掩码返回；本地 passed + QJ 指标挂回；QJ 故障降级不影响本地判定；delaySeconds 重投与失败预算。
- 注册表总数与 scope 语法（camelCase namespace）随新动作更新。
