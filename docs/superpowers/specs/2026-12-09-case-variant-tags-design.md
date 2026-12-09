# Case variant 标签与按 variant 统计设计

- 日期：2026-12-09
- 状态：Approved（2026-12-09）
- 来源：`docs/backlog.md`「TrafficLab 联动：badcase 的 variant 标签」
- 目标仓库：CaseLoop

## 1. 背景与意图

TrafficLab 是 A/B 实验平台，需要把 badcase 按 experiment / variant 切片，回答「这个版本是不是把 badcase 改少了、改轻了」。当前 CaseLoop 的 `cases` 没有 variant 字段，`case.list` 不能按 variant 过滤，也没有按 variant 的聚合端点，所以 TrafficLab 侧把「逐版本 badcase 对比」降级为 `{ enabled: false, reason: "caseloop_pending_variant_tag" }`。

本次改动的意图：让 TrafficLab 通过现有 case API / webhook 给 badcase 打上稳定的 variant 标识，并能一次拿到按 variant 分组的 case 数量与严重度分布，从而移除降级分支。改动必须对既有 API 客户端向后兼容。

## 2. 目标

1. `cases` 增加 nullable 的 `variant_id` / `variant_key`，以新增迁移落地；存量数据不变。
2. `case.create` 接受可选 `variantId` / `variantKey`；webhook 透传；`case.get` / `case.list` 的 case DTO 返回这两个字段。
3. 去重命中未关闭 case 时，把本次上报的 variant 写入 `evidence` 事件，保留同一 query 跨 variant 的关联线索；不改变既有去重匹配语义。
4. `case.list` 支持按 `variantId` 和/或 `variantKey` 过滤。
5. 新增只读动作 `case.statsByVariant`，按 variant 返回 case 总数、状态分布与严重度分布，未打标签的 case 单列 `untagged`；支持 `openOnly` / `statuses` 直接回答“未关闭数”。
6. 更新 README、动作清单、MCP 工具数与 backlog 勾选；补齐 worker（D1）与 Node（SQLite）测试。
7. 保持 `/api` 既有输入/输出行为不变，只做加法；`/v1` 继续与 `/api` 等价。

## 3. 非目标 / 反目标

### 非目标

- 不引入 `case_variants` 关联表，不支持一个 case 同时属于多个 variant。
- 不在 v1 改 Web 上报表单、Cases 列表 UI 或新增 variant 展示列。
- 不新增 CLI 命令。
- 不把 variant 列加入 `case.export` CSV；如需导出，后续单独加。
- 不修改 TrafficLab 仓库；跨项目验收由 TrafficLab 侧完成。
- 不做 Postgres/A5、项目级 IA/角色、Element Plus、外部指标拉取。

### 反目标

- 不把 variant 字段设为必填，不破坏既有 `case.create` 调用。
- 不把 evidence 事件当成独立 case 计数。
- 不把 `variantKey` 当聚合主键；聚合主键是 `variantId`。
- 不跨租户读取或聚合。
- 不因为 variant 统计而改变 case 状态机或去重语义。

## 4. 约束

- Node.js >= 22；pnpm 10.30.3；Drizzle + SQLite（Node）与 D1（Worker）双实现。
- `packages/core/src` 不出现 `@cloudflare/`、`c.env.`、`drizzle-orm/d1`、`db.batch(`、`.run(sql`。
- `packages/{api-client,cli,mcp}/src` 不 import core/worker/web/Cloudflare。
- `/api` 路径、错误信封、既有 action 名称/输入/输出保持不变；`/v1` 等价。
- `queue_jobs` 仍是 A2.1 的唯一新增队列表；本设计只新增 case 列与索引。
- 新动作的输入必须能被 `z.toJSONSchema` 表示，以便 MCP 自动生成工具。
- 迁移必须同时被 Worker D1 测试与 Node SQLite 测试应用。

## 5. 方案选择

### 方案 A：API-first（推荐）

只做 schema、action、webhook、list filter、stats、测试与文档；Web UI 与 CLI 不动。

- 优点：TrafficLab 是 API 消费方；backlog 明确 Web 表单可选；范围最小，验证路径最短；不引入 UI 设计/i18n 额外工作。
- 缺点：CaseLoop Web 用户暂时看不到 variant 标签，也不能在表单里手动填写；只能通过 API/webhook。
- 结论：v1 采用。

### 方案 B：API + Web UI

在 A 之上，给 ReportPage 加 variant 输入，给 CasesPage 加 variant 过滤/展示。

- 优点：人工上报也能打标签，列表可见。
- 缺点：需要 UI 设计、i18n、表单校验、组件测试；backlog 不要求；会显著扩大本任务。
- 结论：不作为 v1；如果后续需要人工打标，再单独排期。

### 方案 C：独立 `case_variants` 关联表

一个 case 可关联多个 variant，统计按关联表展开。

- 优点：语义上最完整，能表达同一 query 在多个 variant 中出现。
- 缺点：改变 case 模型与统计口径；backlog 明确建议用 evidence 事件保留跨版本线索；实现与迁移成本高。
- 结论：不采用。v1 用 case 上的单一 variant + evidence 事件。

## 6. 设计

### 6.1 数据模型与迁移

在 `packages/core/src/db/schema.ts` 的 `cases` 表增加：

```ts
variantId: text("variant_id"),
variantKey: text("variant_key"),
```

均为 nullable，无 default、无 backfill。增加两个索引：

```ts
index("cases_tenant_variant_idx").on(t.tenantId, t.variantId),
index("cases_tenant_variant_key_idx").on(t.tenantId, t.variantKey),
```

用 `pnpm --filter @caseloop/core db:generate` 生成 `0007_*` 迁移与 snapshot。迁移只包含 `ALTER TABLE ... ADD COLUMN` 与 `CREATE INDEX`，对 D1 与 SQLite 都合法。旧代码忽略新列，因此迁移可先于代码发布会话应用；回滚代码不需要回滚迁移。

### 6.2 Case DTO

`CaseDto`（`packages/core/src/domain/case-machine.ts`）增加：

```ts
variantId: string | null;
variantKey: string | null;
```

`serializeCase` 从行读取并返回。`case.get` / `case.list` 自动带上；这是加法，旧客户端忽略未知字段即可。`packages/api-client/src/types.ts` 的 `CaseDto` 同步；Web 现有局部类型不强制更新，但不会因为多字段而报错。

### 6.3 `case.create`

`createInput` 增加：

```ts
variantId: z.string().trim().min(1).max(200).optional(),
variantKey: z.string().trim().min(1).max(200).optional(),
```

**组合约束**：`variantKey` 只能与 `variantId` 一起出现；只给 `variantKey` 返回 `400 invalid_params`。只给 `variantId` 合法，`variantKey` 存 `null`。理由：`variantId` 是聚合主键，key-only 数据无法进入任何 variant 桶，容易产生“看起来打了标签但统计不到”的误解。

`CreateCaseCoreInput` 增加两个可选字段。`createCaseCore` 的原子条件插入与“插入失败后重读”的回退路径都要写入这两列；未提供时写 `NULL`。

去重命中时：

- 匹配语义完全不变：同租户 + query 精确相同 + 未关闭。
- 在既有 `case_events` 的 `evidence` payload 中增加本次上报的 variant；未提供的字段不写：

```json
{ "deduped": true, "query": "...", "variantId": "tl-exp-1:B", "variantKey": "B" }
```

- 不修改既有 case 的 `variant_id` / `variant_key`。case 的 variant 在创建时确定；后续不同 variant 的重复上报通过 evidence 保留关联线索。这与 backlog 的“去重语义不变 + evidence 记录”一致。
- 未带 variant 的旧调用 payload 保持 `{ "deduped": true, "query": "..." }`，既有测试不变。

`case.create` 的 action 描述更新，提及可选 variant 标签；输出形状不变（仍是 `CaseDto`，命中去重时带 `deduped: true`）。

### 6.4 Webhook

`packages/core/src/routes/webhooks.ts` 的 `reportInput` 增加同样的可选 `variantId` / `variantKey`，并原样传给 `case.create`：

```ts
const created = await dispatchAction(..., "case.create", {
  ...parsed.data,
  source: "webhook",
});
```

webhook 响应仍是 `{ caseId, deduped? }`；错误信封不变。`variantKey` 单独出现时由 `case.create` 的 zod 校验返回 `400 invalid_params`。

### 6.5 `case.list` 过滤

`listInput` 增加：

```ts
variantId: z.string().trim().min(1).max(200).optional(),
variantKey: z.string().trim().min(1).max(200).optional(),
```

handler 增加 `eq(cases.variantId, input.variantId)` / `eq(cases.variantKey, input.variantKey)`；两者同时出现时与既有 `status` / `source` / `severity` 一样按 AND 组合。游标分页、返回形状、排序不变。

`case.list` 允许只传 `variantKey`。这是有意与写入侧不同：列表查询是人工排障/搜索，`variantKey`（如 `control`、`B`）跨 experiment 重复时，只按 key 查询会返回多个 experiment 的 case；调用方需要精确范围时应同时传 `variantId`。写入侧仍拒绝 key-only，避免产生无法进入 variant 统计桶的数据。

### 6.6 `case.statsByVariant`（新动作）

放在 `packages/core/src/actions/case-reporting.ts`，与 `case.summary` / `case.export` 同文件，复用日期解析辅助函数。

**名称**：`case.statsByVariant`（MCP 工具名自动为 `cl_case_statsByVariant`）。

**输入**：

```ts
{
  from?: string;           // ISO 时间或 YYYY-MM-DD；按 createdAt 过滤
  to?: string;             // 同上；含端点；date-only 覆盖整个 UTC 日
  variantIds?: string[];   // 1..80 个，每个 1..200 字符
  statuses?: CaseStatus[]; // 1..7 个；按当前状态过滤
  openOnly?: boolean;      // true 时排除 closed（reopened 仍算 open）
  severity?: CaseSeverity;
}
```

`variantIds` 上限为 80：D1 单条查询最多绑定 100 个参数，80 为租户、日期、`statuses`、`severity` 等其他过滤条件留出余量。

`statuses` 与 `openOnly` 可同时使用，按 AND 组合；单状态查询用 `statuses: ["triaged"]`。两者都不传时统计全部状态。

日期语义与 `case.export` 完全一致：

- `from` 含端点（`createdAt >= from`）。
- `to` 为完整时间时含端点（`createdAt <= to`）；`to` 为 `YYYY-MM-DD` 时取 `< 下一个 UTC 日`，即覆盖当天。
- `from` / `to` 解析失败，或 `from > to`（date-only 时 `from >= nextUtcDay(to)`）返回 `400 invalid_params`。

**输出**：

```ts
interface VariantStatusCounts {
  new: number;
  triaged: number;
  attributed: number;
  fixing: number;
  pending_regression: number;
  closed: number;
  reopened: number;
}

interface VariantSeverityCounts {
  low: number;
  medium: number;
  high: number;
  critical: number;
}

interface VariantStatsRow {
  variantId: string;
  variantKey: string | null;
  total: number;
  byStatus: VariantStatusCounts;
  bySeverity: VariantSeverityCounts;
}

interface CaseStatsByVariantOutput {
  variants: VariantStatsRow[];
  untagged: {
    total: number;
    byStatus: VariantStatusCounts;
    bySeverity: VariantSeverityCounts;
  };
}
```

**语义**：

- tagged 的定义是 `variant_id IS NOT NULL`；untagged 是 `variant_id IS NULL`。由于 key-only 在写入时已被拒绝，正常数据中 untagged 的 key 为 null。
- tagged 按 `(variant_id, variant_key)` 分组。同一个 id 若出现多个 key，会产生多行；调用方应保证 id 与 key 的稳定对应。
- 每条 case 计一次，按当前 `status` / `severity` / `createdAt`；不做事件级展开，不区分“当前状态”与“历史曾到达状态”。
- `statuses` / `openOnly` / `severity` / `from` / `to` 同时作用于 tagged 与 untagged。`openOnly: true` 等价于 `status <> 'closed'`；`statuses` 等价于 `status IN (...)`；两者同时出现时 AND。
- `byStatus` 与 `bySeverity` 都基于同一过滤后的集合；`total = sum(byStatus) = sum(bySeverity)`。使用 `statuses` 过滤时，未选中的状态在 `byStatus` 中为 0。
- `variantIds` 只筛选 tagged 行；当它出现时，`untagged` 返回全零（结果被显式限定在所选 variant 内）。未出现时，`untagged` 统计全部未打标签 case。
- `variants` 按 `variantId` 升序、`variantKey` 升序（SQLite 默认 NULL 在前）稳定排序；空结果返回 `variants: []`，`untagged.byStatus` / `untagged.bySeverity` 全部为 0。
- 查询实现：tagged 与 untagged 各一条分组查询，按 `status, severity` 分组（tagged 再加 `variant_id, variant_key`），在 JS 中组装为固定七个 status key 和四个 severity key；计数用 `count(*)`。所有条件都带 `tenantId`。
- 权限：`caseReadPermission`（`tenant_admin` / `member` / `viewer`）；token scope 由既有 `case.*` 覆盖。
- 信任：`trustDefault: "auto"`；审计：`audit: { entity: "case" }`，不额外记录 detail（输入无敏感信息，默认 `{ input: redacted }` 已足够）。
- 非法输入统一 `400 invalid_params`；错误信封与现有 action 一致。

### 6.7 TrafficLab 契约与外部假设

- `variantId` 对 CaseLoop 是不透明字符串；TrafficLab 必须保证它在租户内跨 experiment 唯一，建议使用 experiment-qualified ID（如 `exp-1:B`）或 variant UUID。CaseLoop 不新增 experiment 列；如果 TrafficLab 实际发送 `B` / `control` 这类 experiment 内重复值，多个 experiment 会合并到同一统计桶，需要后续增加 experiment 维度。
- 统计口径是“case 首次创建时的 variant”；同一 query 后续在不同 variant 出现时只写 evidence，不改变 case 归属。TrafficLab 必须接受这个口径；如果需要“每次上报/出现”计数，需要 occurrence/report 表或 evidence 聚合，属于后续扩展。
- `openOnly` / `statuses` / `byStatus` 覆盖“未关闭数”和按状态分布；`untagged` 包含所有 source（manual/webhook/patrol）。如果 TrafficLab 需要排除 manual/patrol，需要后续加 `source` 过滤。
- 响应形状在 TrafficLab 移除降级分支前需由对方确认；CaseLoop 侧保持加法，不阻塞既有客户端。

### 6.8 动作注册、MCP、api-client

- 在 `packages/core/src/actions/index.ts` 注册 `caseStatsByVariantAction`。
- 动作总数从 53 变为 54。更新：
  - `packages/core/test/app-actions.test.ts` 的 53 → 54 与测试名。
  - `packages/worker/test/versioned-api.test.ts` 的 53 → 54。
  - `packages/mcp/test/server.test.ts` 的 catalog 增加 `case.statsByVariant`，断言 53 → 54，并断言 `cl_case_statsByVariant` 存在。
- `packages/api-client/src/types.ts`：
  - `CaseDto` 增加 `variantId` / `variantKey`。
  - `CaseListInput` 增加两个过滤字段。
  - `CaseCreateInput` 增加两个可选字段。
  - 新增 `CaseStatsByVariantInput` / `CaseStatsByVariantOutput` / `VariantStatsRow` / `VariantSeverityCounts`。
- `packages/api-client/src/transport.ts` 的 `case` helper 增加 `statsByVariant: (input = {}) => request("case.statsByVariant", input)`；补一个资源调用测试。
- CLI 不加命令；MCP 不改生成逻辑，只由 meta 自动生成。

### 6.9 文档与 backlog

- `README.md`：
  - 当前进度段补充 variant 标签与 `case.statsByVariant`，动作总数 53 → 54。
  - Case 动作节补充 `case.create` / webhook 的 `variantId` / `variantKey`、`case.list` 过滤参数、`case.statsByVariant` 的输入/输出示例。
  - 动作表增加 `case.statsByVariant`，当前计数改 54；保留历史叙述中的 “A2.0 为 53”。
  - MCP 工具节补充 `cl_case_statsByVariant` 与当前总数 54；历史 “A2.0 共 53” 保留。
- `docs/backlog.md`：勾选 1–4，新增一条完成记录，写明实现 commit（执行时回填）与验收状态；TrafficLab 侧移除降级的验收标记为外部待办。
- 新增 `docs/2026-12-09-case-variant-tags-walkthrough.md`：记录迁移、创建/去重/webhook、list filter、stats 的真实命令与结果（在实现阶段补）。

## 7. 验收与测试

### 7.1 测试矩阵

- **迁移**：Worker D1 与 Node SQLite 都能应用 `0007_*`；新列存在且可空；索引存在；存量 case 的 variant 为 null。
- **`case.create`**：
  - 带 `variantId` / `variantKey` 创建，`case.get` 与 `case.list` 返回两字段。
  - 不带时返回 null。
  - 只带 `variantKey` → `400 invalid_params`。
  - 去重命中：同 query 返回同一 case；case 的 variant 不变；evidence payload 包含本次 variant；未带 variant 的旧场景 payload 不变。
- **Webhook**：
  - bearer token + variant 字段 → 201，case 行落库，source=webhook。
  - 去重命中 → evidence payload 带 variant。
  - key-only → 400 invalid_params。
- **`case.list`**：
  - 按 `variantId`、`variantKey`、两者 AND 过滤；无过滤行为不变；游标分页仍工作。
  - 只传 `variantKey` 时返回跨 experiment 的匹配（显式覆盖该行为）。
- **`case.statsByVariant`**：
  - 默认分组、byStatus 七桶、severity 四桶、untagged 分离；`total = sum(byStatus) = sum(bySeverity)`。
  - `variantIds` 过滤时 untagged 全零。
  - `statuses` / `openOnly` / `severity` 过滤；`openOnly` 排除 `closed`，`reopened` 仍计入；两者同时出现时 AND。
  - `from` / `to`：ISO 含端点、date-only `to` 覆盖全天、非法/倒置 → 400。
  - 空结果、跨租户隔离、viewer 可读。
- **动作面**：
  - `/api/actions/meta` 与 `/v1/actions/meta` 都有 54 个动作，且包含 `case.statsByVariant`。
  - MCP catalog 54 个工具，`cl_case_statsByVariant` 存在；既有工具不变。
  - api-client `case.statsByVariant` 调用正确的 action 名。
- **回归**：`pnpm -r test`、core/worker/server typecheck、server build、core boundary、client boundary。

### 7.2 完成判定

- TrafficLab 可以用 `case.create` / webhook 带 variant 并落库。
- TrafficLab 可以用 `case.list` 按 variant 拉取 case。
- TrafficLab 可以用 `case.statsByVariant` 拿到按 variant 的 total + byStatus + bySeverity + untagged，并可用 `openOnly` / `statuses` 直接取“未关闭数”。
- 既有 53 个动作的路径/输入/输出/错误信封不变；`/api` 与 `/v1` 仍等价。
- README、backlog、walkthrough 更新；全量测试绿。

## 8. 发布与回滚

- 迁移是纯加法：新列 nullable、无 default、无 backfill；旧代码忽略新列，因此可先迁移后发代码，也可代码回滚而保留列。
- 新动作与新过滤参数是加法；旧客户端不受影响。
- 索引会增加少量写入成本；数据量在单团队自部署范围内可接受。
- 如果 TrafficLab 需要停止使用 variant，只需停止发送字段；存量列保留，不影响旧行为。

## 9. 留给 builder 的决定

以下不改变产品行为，由实现者决定：

- 迁移文件/索引的最终命名（按 drizzle-kit 生成结果）。
- stats 查询的具体 SQL 组织（两条分组查询 vs 一条带 `CASE WHEN` 的查询），只要输出语义与测试一致。
- 测试 fixture 的组织方式（新增 `case-variants.test.ts` 或并入 `cases.test.ts` / `case-reporting.test.ts`）。
- 是否为 `case.export` 增加 variant 列（本设计列为非目标；如加，另开任务）。
- Web UI 的 variant 展示/表单（本设计列为非目标；后续单独排期）。

## 10. 已拍板的实现选择（供审阅）

- v1 只做 API/webhook/list/stats，不做 Web UI、CLI、export。
- `variantKey` 写入时必须与 `variantId` 同时出现；只给 key 返回 400。`case.list` 允许只按 key 查询，按跨 experiment 语义记录。
- 去重不修改既有 case 的 variant，只追加 evidence；case 的 variant 在创建时确定（按 case 首次 variant 计数）。
- TrafficLab 被假定发送租户内跨 experiment 唯一的 `variantId`（experiment-qualified ID 或 UUID）；CaseLoop 不新增 experiment 维度。
- stats 的 tagged 定义为 `variant_id IS NOT NULL`；untagged 单列；`variantIds` 过滤时 untagged 全零。
- stats 按 `(variantId, variantKey)` 分组，按 id/key 升序排序；输出包含 `byStatus` / `bySeverity`；支持 `openOnly` / `statuses`。
- 日期语义复用 `case.export`：`from` 含端点，`to` 含端点，date-only `to` 覆盖整个 UTC 日。
