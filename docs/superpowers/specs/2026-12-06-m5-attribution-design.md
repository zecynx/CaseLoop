# M5 归因 Agent + Playbook 设计

日期：2026-12-06。本文档是 M5 里程碑的设计决策记录，补充而非替代绑定产品规格 `docs/2026-12-05-search-badcase-design.md`（规格 :20/:36/:74/:79/:80/:83/:88-90/:96/:103 均为 M5 相关条目，继续有效）。

## 意图与为什么

电商搜索 badcase 闭环的"归因"环节：归因 Agent 自动跑诊断 playbook，产出结构化归因假设（类目 + 置信度 + 证据），人类只做确认。设计规格明确：**归因不定案自动化**——confirm_attribution 默认必须人类执行（:36、:90）。

## 已定决策（brainstorm 结论）

### 1. Playbook 基底：C 偏 A

三个候选：

- **A. 纯 LLM 推理型**：playbook = 内置证据收集 + LLM 假设生成。零租户侧要求；归因深度受限于快照可见信息。
- **B. Connector 诊断端点扩展**：租户配置分词 analyze、同义词测试等诊断端点，playbook 步骤映射到端点。归因最真实，但要求租户侧开发且无验证对象。
- **C. 混合**：A 的完整闭环先落地，B 的扩展点（步骤类型 schema）预留。

**选定 C 偏 A**：M5 交付 A 的完整闭环（agent 提议 → 人类确认 → 拒绝重跑），playbook 框架以"步骤类型名 + 参数"的 steps schema 兑现规格 :80 的"配置化、可扩展"承诺；真实诊断端点（换分词重放、同义词命中查询等）日后作为新步骤类型加入，不推翻框架。理由：M5 核心价值是闭环机制 + 假设质量；诊断端点是租户侧工程，现在建了没有验证对象。

### 2. 单 playbook + 环节可跳过（不建路由层）

一个租户一个默认 playbook（v1 不做按 case 来源/类目的多 playbook 路由）。跳过机制两层：

- **配置层**：steps 数组每项带 `enabled`，租户可在自己的 playbook 配置里禁用某步。
- **运行时**：前置条件不满足自动跳过，记录 `skipped` 及原因进 playbook 运行记录（例：无历史快照 → `snapshot_diff` 跳过，沿用 M4 previous-null 语义；case 无快照 → `latest_snapshot` 跳过）。

### 3. 触发与执行管线

- case 进入 `triaged` 时**自动入队**归因任务：新队列 `CASE_ATTRIBUTION`，consumer 复用 M3/M4 模式（逐消息 ack/retry、业务失败记录不 retry、意外失败 retry）。
- **自动入队的唯一路径是 `case.transition` 进入 triaged**（`new → triaged` 与 `reopened → triaged`）。`case.rejectAttribution` 自身执行 `attributed → triaged` 但**不入队**——拒绝后由人决定何时重跑（`attribution.run`），不自动死循环。
- `attribution.run` 动作（member/system）手动触发/重跑；**前置条件：case 必须处于 triaged**，否则 400 invalid_params（其他状态下的假设无法被 confirm，跑了也是浪费）。
- consumer 幂等：执行前复查 case 仍在 triaged，不在则 ack 跳过且不写 run（M4 删除任务先例）；队列重试的重复提案窗口按 M3/M4 的 at-least-once 语义接受（重跑产生新 proposed 行，旧行留作历史，不视为损坏）。
- consumer 内 system actor 形状沿用 M4（`{type:"system", userId:null, scopes:["*"]}`）；信任门控与 M4 patrol 相同模式。

### 4. 默认 playbook 步骤（v1 内置步骤类型）

| 步骤类型 | 产出证据 | 跳过条件 |
|---|---|---|
| `latest_snapshot` | 最新快照结果列表（截断至快照上限） | case 无任何可用快照 |
| `snapshot_diff` | 与前一快照的结果集差异（新增/消失/序变） | 同分组快照 < 2 条 |
| `query_features` | query 长度、特殊字符、类目分布、热词特征 | 无（总能产出） |
| `case_history` | 时间线摘要、历史归因（含被拒绝的）、复发计数 | 无历史事件 |
| `llm_hypothesis` | `{category, confidence, hypothesis, evidenceRefs}` | 前置步骤全部无产出 或 LLM 不可用 → run 失败 |

**快照证据集的口径**（builder 检查裁决）：case 的快照集 = `caseId = 本 case` 的快照 **∪** 与本 case 同 (tenantId, query) 的 case-less patrol 快照。按 (connectorId, query) 分组（M4 语义），每组取最新 + 前一条做 diff，全部分组（通常 1 个）喂给 LLM。patrol 快照持续以 case-less 形式到达，此口径让归因看到 query 的最新漂移。

**步骤失败语义**：证据步骤业务失败（如快照 JSON 损坏）→ 该步记 `failed` 及原因，**run 继续**，`llm_hypothesis` 带着剩余证据跑（降级并记录，与跳过同哲学）；所有证据步骤都无产出（全跳过或全失败）→ run 整体 `failed`（无证据基础的假设不产出）。

`llm_hypothesis` 固定为最后一步（不可禁用、不可重排——v1 约束）：前序步骤的结构化证据以围栏 JSON 喂给 purpose=attribution 的 provider，zod 严格解析输出，沿用 M4 `domain/llm.ts` 的注入防护与错误分类（`llm_not_configured` / `llm_call_failed` / `llm_bad_response`）。prompt 设计沿用 M4：system 声明任务与输出 schema，外部数据全部围栏。

**evidence 落库口径**：`attributions.evidence` 存**解析后的自包含证据数组**（每项含来源步骤 + 内容摘要），不存指向 run 的引用——归因卡片不依赖 attribution_runs 的存留。LLM 输出的 evidenceRefs 在写入时对照 run 的步骤产出解析。

### 5. 动作集与信任

| 动作 | 角色 | trustDefault | 说明 |
|---|---|---|---|
| `attribution.run` | member/admin（system 内部直调 core） | auto | 手动触发/重跑归因 |
| `case.confirmAttribution` | member/admin | **confirm** | proposed → confirmed；triaged → attributed；更新 currentAttributionId |
| `case.rejectAttribution` | member/admin | **confirm** | proposed → rejected + 理由进时间线；attributed → triaged（规格 :74 失败路径） |
| `attribution.list` | 三角色 | auto | case 的归因历史 |
| `playbook.get` / `playbook.update` | 读三角色 / 写 admin | auto | 租户 playbook 配置（steps enabled 开关） |

人类手动归因：复用 propose 路径（`proposedBy: "human"`，confidence 可空——schema 已支持），经由 confirmAttribution 直接确认（人类提出的假设 confirm 语义不变）。

**读模型**（builder 检查裁决）：
- `case.get` 响应增加 `pendingAttribution`（最新一条 status=proposed 的归因，可空）与 `latestAttributionRun`（最近一次 run 的摘要：status/llmError/createdAt，可空）——归因卡片与"最近失败原因"都从这里读，不新增 run 读取动作。
- `confirmAttribution` 确认该 case **最新的 proposed 归因**（重跑产生新 proposed 行，旧的留作历史）；confirm 时写 `attribution` 时间线事件，propose 成功也写（提案对人可见是产品核心）。
- `currentAttributionId` 语义不变：仅由 confirm 设置。**`reopened → triaged` 时清空**（旧归因留在历史列表，状态保持 confirmed 但不再 current）——triaged ⟺ 无当前归因，状态机语义纯净，"待归因"过滤（见 §8）因此就是 `status=triaged`。复发时的上次归因仍在折叠历史中可查。

信任门控：confirm/reject 的 trustDefault 为 confirm → token actor 默认不能确认归因（规格 :90"必须人类确认"）；session 用户（人）不受 trust 限（M3 语义）。租户可显式 trust.set 翻转为 auto 实现"配置的自动确认"（规格 :74 括号允许）。

### 6. 数据模型

新表 `playbooks`：id、tenantId、name、steps JSON（`[{type, enabled, params?}]`）、isDefault、时间戳。tenant 首次需要时种子默认 playbook（lazy seed，避免迁移期跨租户批量写入）。

新表 `attribution_runs`（playbook 运行记录，规格 :79 要求）：id、tenantId、caseId、playbookId、status（running/completed/failed）、steps 结果 JSON（每步 status: completed/skipped/failed + 证据或原因）、llmError（可空）、attributionId（产出，可空）、时间戳。consumer 每次执行写一条 run；attributions 行由 `llm_hypothesis` 成功产出（status proposed、proposedBy agent）。

`attributions` 表（M2 已建）不动：category 枚举七类、hypothesis、confidence 0-100 可空、evidence JSON、status proposed/confirmed/rejected、proposedBy human/agent。

### 7. LLM 降级语义

purpose=attribution 未配置 / 调用失败 / 输出非法 → run 记 failed + llmError，时间线写失败事件，**case 状态不动**，人可手动归因或稍后重试。与 M4 哲学不同处：M4 是"降级继续"（规则照跑），M5 是"不产出假设"——没有 LLM 就没有假设可产，硬降级为空结果会比失败更误导。

### 8. UI

- **Case 详情页归因卡片**（规格 :96）：当前假设（类目 badge + 置信度条 + 假设文本 + 证据列表）+ 确认/拒绝按钮（拒绝弹理由输入框）+ 历史归因折叠列表（含被拒绝的及理由）；无当前假设时显示"运行归因"按钮 + 最近一次 run 的失败原因（若有）。
- **Case 列表**：加"待归因"过滤（`status=triaged`——因 reopened→triaged 清空 currentAttributionId，triaged 即无当前归因，含有待确认提案的 case 也在内，正是需要人做 confirm/reject 决策的队列）。
- viewer 只读；确认/拒绝/运行按钮仅 member/admin。

### 9. MCP

全部新动作自动经注册表 → MCP 工具暴露（方案 C 结构保证），外部 Agent 可拉待归因列表、跑归因、确认/拒绝——规格 :89 的"远程操作员"场景在 M5 完整成立。

## 非目标（M5 不做）

- 多 playbook 路由（v2 加路由不破坏 schema）
- 真实诊断端点步骤类型（换分词重放等；框架已预留）
- 归因质量的 prompt 调优基准（产品调优，非正确性）
- 回归验证（M6）、QueryJudge 互通（M6）

## 留给实现者的

- playbook steps JSON 的精确 zod schema 与种子默认参数（各证据步骤的截断上限等）
- `llm_hypothesis` 的 prompt 文本与 evidenceRefs 引用格式
- 归因卡片的具体布局（沿用 dark ui primitives 与既有页面惯例）
- attribution_runs.steps 结果 JSON 的逐步骤结构

## 验证

- 端到端走查（沿用 M3/M4 走查惯例）：case 进 triaged → 自动归因 → 假设产出 → 确认 → attributed；拒绝 → triaged + 理由；LLM 未配置 → run failed + 状态不动；手动归因路径。
- Review Focus 候选：跳过机制两层都正确；trust confirm 对 token actor 生效；LLM 故障不污染状态机；证据围栏与 zod 严格解析。
