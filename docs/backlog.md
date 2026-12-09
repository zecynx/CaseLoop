# CaseLoop backlog（跨项目集成缺口）

日期：2026-12-06

记录跨项目集成暴露、但不属于当前里程碑承诺的缺口。每条标注来源、现状、建议处理方式与完成判定；补齐后勾选并注明里程碑或 commit。

## TrafficLab 联动：badcase 的 variant 标签

**来源**：TrafficLab M5「姐妹项目联动」spike B（2026-12-06），验证 CaseLoop 现有 API 能否支撑「逐版本 badcase 对比」。结论见 `../TrafficLab/docs/spikes/2026-12-06-spike-b-caseloop-integration.md`。

**为什么需要**：TrafficLab 是 A/B 实验平台，badcase 要能按 experiment / variant 切片，才能回答「这个版本是不是把 badcase 改少了、改轻了」。CaseLoop 设计文档中的「关联 query 集标签」（`docs/2026-12-05-search-badcase-design.md`，Case 实体）目前未实现：Cases 模型没有任何 variant 字段，`case.list` 只支持 `status` / `source` / `severity` 过滤，也没有按 variant 的聚合端点。

**现状（截至本条记录：M1–M3 已交付，M4 巡检引擎在计划阶段）**：

- `cases` 表（`packages/worker/src/db/schema.ts`）字段为 `query`、`title`、`description`、`source(manual|webhook|patrol)`、`status`、`severity(low|medium|high|critical)`、`assigneeId`、`currentAttributionId`、`recurrenceCount` 与时间戳，无 variant 相关列。
- `case.list`（`packages/worker/src/actions/case.ts`）过滤条件只有 `status` / `source` / `severity`，配游标分页。
- 没有按 variant 的计数或严重度聚合动作。

**对 TrafficLab 的合同影响（已按合同降级）**：TrafficLab 侧 sb 联动（CaseLoop 连接器：endpoint + token + 连通性测试）可用；「逐版本 badcase 对比」区块在实验报告与 UI 中统一降级为 `{ enabled: false, reason: "caseloop_pending_variant_tag" }` 并隐藏。本条目补齐、TrafficLab 消费端接入后，该降级分支移除并启用对比区块。降级语义与原因码属于 TrafficLab 侧实现，CaseLoop 不感知该字段。

### 缺口清单

- [x] **1. `cases` 增 `variant_id` / `variant_key` 标签字段**。两列均为 nullable 文本：`variant_id` 存 TrafficLab variant 的稳定标识（对比与聚合的主键），`variant_key` 存人读 key（如 `control` / `B`，用于展示与排障）。上报与 webhook 可携带，把 badcase 关联到 TrafficLab 的 experiment / variant。
  - `case.create` 的 zod 输入增加可选 `variantId` / `variantKey`；未携带时保持 `null`，不做推断。
  - `POST /api/webhooks/report` 的 body 透传这两个字段；Web 上报页是否暴露为表单字段由实现决定（建议至少保留 API/webhook 入口，表单可作为可选项）。
  - 去重语义不变：仍按「同租户 query 精确相同 + 未关闭 case」判定。命中既有 case 时，若本次上报携带了 variant，建议在时间线追加 `evidence` 事件记录 `{ variantId, variantKey }`，保留同一 query 跨版本的关联线索。
  - 巡检（`source = "patrol"`）产生的 case 无 variant 上下文，保持 `null`；若未来巡检任务绑定 variant，再单独扩展。
- [x] **2. `case.list` 增 variant 过滤参数**。新增可选 `variantId` / `variantKey`，与既有 `status` / `source` / `severity` 同层 AND 组合；游标分页与返回形状不变。
  - 未传参数时行为与现在完全一致，保证向后兼容。
- [x] **3. 按 variant 的计数 / 严重度聚合端点**。供 TrafficLab「逐版本 badcase 对比」区块消费，避免对方拉全量 case 自行聚合。
  - 动作名暂定 `case.statsByVariant`（落地时可改），只读，权限与 `case.list` 一致，`case.*` scope 自然覆盖。
  - 输入建议：时间窗 `from` / `to`（UTC ISO，按 `createdAt`）、可选 `variantId` 列表、可选 `status` / `severity` 过滤。
  - 输出建议：按 variant 分组 `{ variantId, variantKey, total, bySeverity: { low, medium, high, critical } }`；未标注 variant 的 case 单列 `untagged`，不混入任何 variant。
  - 计数口径：一条 case 计一次，不做事件级展开；v1 不区分「当前状态」与「历史曾到达状态」，如 TrafficLab 需要「未关闭数」可后续加 `status` 过滤组合。响应形状在实现前与 TrafficLab 对照一次。
- [x] **4. 文档与测试**。README 的 case / webhook 节补充两个字段与过滤参数，动作清单加入聚合动作；worker 测试覆盖：字段透传与空值、去重命中时 variant 证据、过滤组合、聚合分组与 `untagged` 计数。
  - 迁移为新增 nullable 列，存量数据不受影响；如需按 variant 查询，补 `(tenant_id, variant_id)` 索引。

**完成记录（2026-12-09）**：variant 列、create/webhook 透传、`case.list` 过滤、`case.statsByVariant` 与测试已在 `case-variant-tags` 分支（`c2c2062..cbd3e5a`）落地；TrafficLab 侧移除 `caseloop_pending_variant_tag` 的验收仍由 TrafficLab 仓库完成。

### 完成判定

- `case.create` / webhook 能携带 variant 并落库；`case.list` 能按 variant 拉取；聚合端点返回按 variant 的计数与严重度分布。
- TrafficLab 侧移除 `caseloop_pending_variant_tag` 降级、启用逐版本 badcase 对比区块（验收在 TrafficLab 仓库完成）。
