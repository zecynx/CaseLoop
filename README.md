# CaseLoop · 搜索 Badcase 闭环平台

面向电商搜索团队的开源 badcase 闭环平台：把散落在 IM 截图、客服工单和运营表格里的 badcase 收进同一个结构化台账，让「上报 → 归因 → 修复 → 验证 → 复发检测」这条链路可追溯、可回归。Agent 是产品的一等公民操作者——补全、巡检、归因、回归与人类使用同一套动作 API，能力对等由结构保证，而不是靠约定。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M5）**：M1 的 monorepo 脚手架、以命令层为中心的领域建模、多租户认证、Bearer API token、成员管理与审计日志已就绪；M2 新增 case 台账与 7 状态的状态机、结构化归因、搜索连接器（REST / Elasticsearch / Solr preset，凭据加密）、快照捕获/对比/保留，以及由动作注册表生成的 stdio MCP server；M3 新增被动上报通道（Web 上报页 + `POST /api/webhooks/report`）、队列驱动的补全 Agent（自动重放 query 抓取快照）、租户级 trust 策略执行与 API token scopes；M4 新增巡检引擎（dispatcher cron + `case-patrol` 队列 + 分层 query 池）、规则与可选 LLM 相关性判定、`/patrol` 巡检管理页和 `/admin/llm-providers` LLM Provider 配置页；M5 新增归因 Agent（case 进入 `triaged` 自动投递 `case-attribution` 队列，按租户 playbook 收集快照/差异/query 特征/历史证据，由 `purpose=attribution` 的 LLM 产出结构化归因提案）、4 个新增动作（`attribution.run` / `attribution.list` / `playbook.get` / `playbook.update`；M2 的归因三动作适配新契约），以及 case 详情页的归因卡片与「待归因」过滤。当前没有在线 demo，按下方「快速开始」在本地或自己的 Cloudflare 账号运行。

## 产品定位

搜索团队的日常是「发现问题 → 归因 → 修复 → 验证」，但具体 badcase 的跟进往往依赖人工：没有状态机、没有结构化归因、没有回归验证，于是「上周修了这周又坏」反复发生。CaseLoop 用一个多租户台账统一管理这些 badcase，把双通道入口（被动上报 + 主动巡检）汇入同一个 case 模型，并让 Agent 深度参与补全、巡检、归因和回归验证；人类在 Web UI 上点按钮与 Agent 调用 API/MCP 执行的是同一个领域动作。产品可自部署、可接入任意 REST / Elasticsearch / Solr 搜索源（M2 起），不与某一家公司的搜索架构强耦合。

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/core/src/actions/registry.ts` 注册。每个动作声明：

```ts
{
  name: "member.invite",          // 唯一名称；MCP 工具名为 cl_<name>（点号转下划线）
  description: "...",              // 供 MCP / Agent 阅读
  input: z.object({ ... }),        // zod schema，同时用于校验与工具参数
  permission: { kind: "role", roles: [...] },
  trustDefault: "auto" | "confirm",// M3 信任策略元数据
  audit: { entity: "membership" },
  handler: async (ctx, input) => { ... },
}
```

任何状态变更都必须经过 `dispatchAction`（`packages/core/src/actions/dispatch.ts`），顺序固定为 **解析 → zod 校验 → 权限 → scope → trust → handler → 审计**。路由层不允许绕过命令层直接写库：

```
Web UI (Vue) ─┐
              ├──▶ POST /api/actions/:name ──▶ dispatchAction ──▶ action handler
MCP (stdio) ──┤         （同一动作契约）              │
Webhook ──────┘                                       ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      ├─ scope（token 允许的动作）
                                                      ├─ trust（token 是否需要人类确认）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与 MCP 是同一动作层的两个客户端**。MCP 工具由 `GET /api/actions/meta` 的动作注册表生成，参数 schema 直接来自 zod，因此人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`cl_session` cookie，7 天滑动过期）；Agent 使用 Bearer API token（`cl_…`，只存哈希）。
- **被动通道**：Web 上报页（`/report`）与 `POST /api/webhooks/report` 都只是 `case.create` 的入口，`source` 分别为 `manual` / `webhook`，不绕过命令层。
- **补全 Agent**：新建 case 时把 `{ caseId, tenantId }` 投递到 `case-enrich` 队列（去重命中既有 case 时不投递），消费者异步重放 query 抓取快照并写回时间线；人类与 Agent 看到的是同一条 case 时间线。
- **巡检 Agent**：`*/5 * * * *` 的 dispatcher cron 扫描到期 `PatrolTask`，把 `{ taskId, tenantId }` 投递到 `case-patrol` 队列；消费者逐 query 复用快照机制（`trigger: "patrol"`、无 `caseId`）抓取，规则引擎与可选 LLM 判定产生 hits。命中在 trust 允许时经 `patrol.openCase` 开 case（复用 M2 去重规则），否则只保留 hits 等人工确认。
- **归因 Agent**：`case.transition` 进入 `triaged` 时把 `{ caseId, tenantId }` 投递到 `case-attribution` 队列；消费者复查 case 仍在 `triaged` 后，按租户 playbook 执行内置证据步骤与 `llm_hypothesis`，产出 `proposed` / `proposedBy: "agent"` 的归因提案并写入时间线。提案不改变 case 状态，确认或拒绝由人类动作完成（默认 trust `confirm`）；拒绝后重跑由 `attribution.run` 显式触发，避免自动死循环。
- **规则优先、LLM 可降级**：巡检中 LLM provider 缺失、调用失败或输出不合法只写入 run 的 `stats.llmError`，规则命中与 case 创建照常完成；归因则不同——没有 LLM 就没有假设可产，run 记 `failed` + `llmError`，case 状态不动，不会降级为空提案。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/core` | 平台无关的领域层：Drizzle schema/迁移、命令层与 44 个动作、认证原语、连接器、快照/巡检/归因消费者、Cron 业务逻辑；只依赖 Drizzle/zod/WebCrypto/fetch |
| `packages/worker` | Cloudflare 适配层：Hono 路由、D1/KV/Queues/AI/ASSETS binding、Argon2 密码哈希、队列与 scheduled 入口；A1 期间保留兼容 shim |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI：台账、详情（含归因卡片）、上报、巡检管理、连接器 / LLM Provider / 信任策略 / 令牌设置 |
| `packages/mcp` | stdio MCP server：从动作注册表生成 `cl_*` 工具 |
| `docs` | 设计文档与实施计划 |

> **A1 过渡结构**：`packages/worker` 中带 `// A1 compatibility shim; remove in A2.` 的文件只做转导出或旧签名适配，不含业务逻辑；新代码应直接从 `@caseloop/core/*` 导入。schema 变更后运行 `pnpm --filter @caseloop/core db:generate`，迁移生成到 `packages/core/drizzle`。

## 快速开始

前置：Node.js ≥ 20（Vite 7 实际要求 20.19+）、pnpm 10、[wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI 与 Cloudflare 账号。本地开发使用 Miniflare 模拟的 D1 / KV，平台本身不需要联网；连接器测试与快照会访问你配置的搜索 endpoint。

```bash
# 1. 安装依赖
pnpm install

# 2. 创建 Cloudflare 资源（一次性）
pnpm --filter worker exec wrangler d1 create caseloop-db      # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS # → id
pnpm --filter worker exec wrangler queues create case-enrich    # 补全 Agent 队列
pnpm --filter worker exec wrangler queues create case-patrol    # 巡检 Agent 队列
pnpm --filter worker exec wrangler queues create case-attribution # 归因 Agent 队列
```

把上一步输出的 id 回填到 `packages/worker/wrangler.toml`（`database_name` 保持与远程资源名一致）：

```toml
[[d1_databases]]
binding = "DB"
database_name = "caseloop-db"
database_id = "<d1 database_id>"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<kv namespace id>"
```

```bash
# 3. 应用本地迁移（D1 schema，包含 M2/M3 的 cases / case_events / attributions / snapshots / search_connectors / trust_policies、M4 的 llm_providers / patrol_*、M5 的 playbooks / attribution_runs（0004），以及 api_tokens.scopes）
pnpm --filter worker exec wrangler d1 migrations apply DB --local

# 4. 配置连接器凭据加密 key（本地 .dev.vars，已被 .gitignore 忽略）
#    不要直接复制模板：必须写入一个真实的 32 字节 key
printf 'CREDENTIAL_KEY=%s\n' "$(openssl rand -hex 32)" > packages/worker/.dev.vars

# 5. 构建一次前端静态资源（wrangler 的 ASSETS 目录必须存在）
pnpm --filter web build

# 6. 启动 Worker API（本地 D1/KV）→ http://localhost:8787
pnpm --filter worker dev
```

此时打开 <http://localhost:8787> 即可使用构建好的 UI。若要前端热更新，另开一个终端：

```bash
pnpm --filter web dev   # http://localhost:5173，/api 代理到 8787
```

`wrangler dev` 会同时模拟 `case-enrich`、`case-patrol` 与 `case-attribution` 队列，补全、巡检与归因消息都由本地消费者异步处理，不需要额外启动进程。cron 在本地不会自动触发：巡检可在 `/patrol` 点「立即运行」（`patrolTask.run`），或用下方「巡检引擎」中的本地 scheduled 调用手动触发 dispatcher。首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。

> **M2 只新增一个 secret：`CREDENTIAL_KEY`**。它用于 AES-256-GCM 加密连接器凭据（存储格式 `enc:v1:<base64(iv)>:<base64(ct+tag)>`，12 字节随机 IV），必须是 32 字节密钥：64 位 hex（`openssl rand -hex 32`）或 44 位 base64（`openssl rand -base64 32`）均可。本地开发写入 `.dev.vars`（模板见 `packages/worker/.dev.vars.example`），生产用 `pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY`。key 缺失或畸形时，连接器凭据相关操作（创建/更新/测试、快照捕获，以及已有连接器的列表）一律返回 `503 encryption_not_configured`（fail-closed）；key 材料不会出现在日志或 API 响应中。M1 没有 secret。M3 新增 `CASE_ENRICH` 队列 binding；M4 新增 `CASE_PATROL` 队列 binding、`AI` binding 与 `*/5 * * * *` cron trigger；M5 新增 `CASE_ATTRIBUTION` 队列 binding。M4/M5 都没有新增 secret（LLM provider 的 apiKey 复用 `CREDENTIAL_KEY` 加密）。

## Case 台账与状态机

M2 的 case 是搜索 badcase 的唯一结构化载体：同租户内每个 case 记录 query、标题/描述、来源（`manual` / `webhook` / `patrol`）、严重级别、状态、当前归因，以及完整时间线。所有写操作都走命令层动作，因此 Web UI 与 Agent 执行的是同一套规则。

### 状态机

```mermaid
stateDiagram-v2
    [*] --> new
    new --> triaged
    triaged --> attributed: 确认归因
    attributed --> triaged: 拒绝归因 / 手动回退
    attributed --> fixing
    fixing --> pending_regression
    pending_regression --> fixing: 回归失败（M6 动作）
    pending_regression --> closed
    closed --> reopened: 复发
    reopened --> triaged
```

- 7 个状态：`new`、`triaged`、`attributed`、`fixing`、`pending_regression`、`closed`、`reopened`。
- `case.submitAttribution` 只追加归因提案，不改变 case 状态；`case.confirmAttribution` 把 `triaged` 推进到 `attributed`；拒绝已确认的归因（`case.rejectAttribution`）回到 `triaged`，拒绝未确认的竞争提案不改变状态。确认/拒绝归因的 `trustDefault` 为 `confirm`，默认必须由人类执行。
- 归因类目固定为：`分词`、`同义词`、`召回`、`排序`、`数据`、`前端`、`其他`。
- M5 起 `case.transition` 进入 `triaged` 会自动投递归因任务（`new → triaged`、`reopened → triaged` 与手动回退 `attributed → triaged`）；任何进入 `triaged` 的迁移都会清空 `currentAttributionId`（旧归因保留为历史），`attribution.run` 手动重跑仅限 `triaged`。`case.get` 额外返回 `pendingAttribution`（最新 proposed）与 `latestAttributionRun`（最近一次 run 摘要）。
- 每次状态迁移都写入 `case_events` 时间线（`transition` / `attribution` / `evidence` / `snapshot` / `note`）；`case.get` 返回时间线与当前归因，详情页据此渲染。
- **去重**：同租户内 query 完全相同且存在未关闭 case（`status != closed`，`reopened` 算未关闭）时，`case.create` 不新建，返回既有 case 并附带 `deduped: true`，同时在其时间线追加一条 `evidence` 事件。
- `case.list` 支持按 `status` / `source` / `severity` 过滤，并使用与审计日志一致的游标分页（`nextCursor`）。

## 被动上报与补全 Agent

M3 把被动上报收进两条入口，并在 case 创建后自动补全上下文。两条入口都只调用 `case.create`，因此权限、去重、审计与补全触发完全一致。

### Web 上报页

- 路由 `/report`，`member` 与 `tenant_admin` 可见（`viewer` 隐藏，worker 权限兜底）。
- 表单字段：`query`（必填，≤500 字符）、`description`、`severity`；提交即 `case.create`，`source="manual"`。
- 创建成功后跳转 `/cases/:id`，并提示「补全 Agent 正在重放抓取，稍后在时间线查看 enrichment 事件」；命中已有未关闭 case 时提示去重并跳转到既有 case。
- 补全异步执行，因此详情页可能先显示空时间线，稍后出现 `snapshot` 与 `evidence(enrichment)` 事件。

### Webhook 入口

```http
POST /api/webhooks/report
Authorization: Bearer cl_<64 位小写十六进制>
Content-Type: application/json

{"query":"蓝牙耳机 延迟","description":"客服工单 #1234","severity":"high"}
```

- 认证复用 Bearer API token（session cookie 也可用）；actor 与租户只来自凭据，不读取 body。token 的 scopes / trust 策略在 `dispatchAction` 内自然生效。
- body：`query`（必填）、`description?`、`severity?`（`low` / `medium` / `high` / `critical`）。
- 成功 `201 {"caseId":"…"}`；命中未关闭 case 去重时额外返回 `"deduped": true`。
- 错误沿用 M1 envelope：无/无效凭据 `401 unauthorized`、非法 body `400 invalid_params`、权限不足 `403 forbidden`、scope/trust 拒绝见下文。

### 补全 Agent（Queue）

- 配置在 `packages/worker/wrangler.toml`：producer binding `CASE_ENRICH` → queue `case-enrich`；consumer `max_batch_size = 10`、`max_retries = 3`。默认导出同时保留 `fetch` 委托与 `scheduled` 快照清理，`queue` handler 按 `batch.queue` 分发，未知队列 ack 并记日志。
- **触发**：新建 case 时（任意 source；去重命中既有 case 时不投递）在 handler 内 best-effort 投递 `{ caseId, tenantId }`；`CASE_ENRICH` binding 缺失时只记日志，不影响创建。
- **执行**：消费者读取 case，选择租户最早创建的连接器（`ORDER BY createdAt ASC LIMIT 1`），以 `trigger: "enrichment"` 复用 M2 快照机制重放 query；成功时写快照事件，并追加 `kind:"evidence"`、`payload.type:"enrichment"` 的证据事件（含 `snapshotId`、`itemCount`）。
- **幂等**：case 已存在 `payload.type:"enrichment"` 的 evidence 事件时直接跳过，重投递不会产生重复快照或重复事件。
- **失败语义**：无连接器、fetch 失败、解密失败等业务错误写入 `kind:"evidence"`、`payload.type:"enrichment_failed"` 的事件（含 `code`、`message`）后 **ack，不重试**；消息中的凭据按 M2 `sanitizeErrorMessage` 清洗。D1 等系统性错误才 `retry()`，交给队列按 `max_retries` 重投。
- 本地 `wrangler dev` 自动模拟队列消费；生产需要先 `wrangler queues create case-enrich`（见「部署」）。

## 搜索连接器

连接器只描述「怎么请求搜索源、怎么把响应映射成统一条目」，不做 per-engine adapter；Elasticsearch 与 Solr 只是内置 preset，任何返回 JSON 的 REST 搜索接口都可以接入。

| 配置 | 说明 |
| --- | --- |
| `endpoint` | 搜索接口基础 URL，例如 `http://127.0.0.1:8899/search` |
| `requestTpl.method` | `GET` 或 `POST` |
| `requestTpl.path` | 拼在 `endpoint` 后的路径，可含 `{{query}}`；路径变量会做 URL 编码 |
| `requestTpl.headers` / `queryParams` | 可含 `{{query}}`、`{{size}}`、`{{offset}}`；query 参数由 `URLSearchParams` 编码 |
| `requestTpl.body` | 仅 POST 使用；JSON body 建议用 `{{query_json}}`（JSON 转义后的 query，不含外层引号） |
| `responseMap.items` | 指向结果数组的 JSONPath，例如 `$.data[*]` |
| `responseMap.fields` | `item_id` 必填；`title` / `category` / `imageUrl` / `price` 可选；`attrs` 可把额外字段原样带入 |
| `authConfig` | `none` / `header` / `query`；`name` + `value` 指定请求头名或 query 参数名 |

- **模板变量**：`{{query}}`（原始 query）、`{{query_json}}`（JSON 转义）、`{{size}}`、`{{offset}}`（当前恒为 0）。
- **JSONPath 子集**：`$`、`.key`、`[n]`、`[*]`、`['key']`（或双引号）。CRUD 时校验，非法路径返回 `400 invalid_params`；合法但数据中不存在的路径解析为 `undefined`，不抛错。
- **标准化条目**：`item_id` 缺失或为空字符串的条目会被跳过；重复 `item_id` 保留首次出现；`rank` 为去重后的数组下标 + 1。数字/布尔字段按字符串返回，对象/数组/`null` 归一为 `null`。
- **preset**：Generic REST 使用 `$.data[*]`；Elasticsearch 使用 `$.hits.hits[*]` 并映射 `_source.*`；Solr 使用 `$.response.docs[*]`。preset 只预填表单，保存前仍由 worker 校验。
- **凭据与 fail-closed**：整段 `authConfig`（含类型与 name）以 AES-256-GCM 加密存储；API 输出时 `value` 恒为 `••••`。`CREDENTIAL_KEY` 缺失或畸形时，创建/更新/测试、快照捕获，以及非空连接器列表返回 `503 encryption_not_configured`，不会降级为明文（`connector.delete` 不需要 key，可用于清理）。
- **超时与错误**：请求总超时 10 秒（含读取响应体）。错误码为 `invalid_config`、`fetch_failed`、`http_error`、`invalid_json`、`mapping_error`；错误信息中的凭据会按 raw / `encodeURIComponent` / form-encoded 三种形式替换为 `[redacted]`。
- **权限**：`connector.create/update/delete` 仅 `tenant_admin`；`connector.test` 允许 `tenant_admin` 与 `member`；`connector.list` 对所有已登录角色开放。
- **连通性测试**：`connector.test` 用 query 发起一次真实请求，返回 `{ ok, itemCount, sample }`（样本最多 5 条）或 `{ ok: false, error: { code, message } }`。设置页的「测试」按钮就是调用该动作。

## 快照与保留策略

- `snapshot.capture` 通过连接器重放 query，保存标准化结果、原始响应（最多 256 KiB，超出时截断并置 `truncated: true`）、以及相对同一差异分组上一份快照的 `diffSummary`。
- `diffSummary` 包含 `added`、`removed`、`rankChanged`（`item_id` + `from`/`to` 排名）、`total.before`/`total.after`。**差异分组**为「租户 + case + connector + query」（无 `caseId` 时 case 维度为 `null`）；快照只与同组上一份比较，组内第一份的 `diffSummary` 为 `null`。
- **保留分组**与差异分组不同：有 `caseId` 时按「租户 + case」保留（同一 case 下不同 connector/query 共享 10 份额度）；没有 `caseId`（巡检/回归预演）时按「租户 + connector + query」保留。
- **保留**：每个保留分组只保留最近 `SNAPSHOT_KEEP = 10` 份快照，由 Cron `23 * * * *`（每小时第 23 分钟）清理；清理幂等，第二次运行不会删除任何数据。触发器已在 `packages/worker/wrangler.toml` 的 `[triggers] crons` 中声明。
- 本地 `wrangler dev` 不会自动触发 Cron。需要手动验证时：

  ```bash
  curl -X POST "http://localhost:8787/cdn-cgi/local/explorer/api/local/scheduled?worker=caseloop" \
    -H 'content-type: application/json' \
    -d '{"cron":"23 * * * *"}'
  ```

  其中 `worker=caseloop` 对应 `wrangler.toml` 的 `name`。

## 巡检引擎（M4）

M4 把「主动巡检」接入同一个 case 模型：定时对分层 query 池重放搜索，用规则和可选 LLM 判定发现「悄悄变坏」，命中后按信任策略自动开 case 或只留待人工确认。巡检与被动上报共用快照、去重规则和 case 时间线。

### 分层 query 池与巡检任务

- `patrol_queries` 每行是 `{ query, layer }`。`layer` 是用户自定义的自由文本（1–50 字符，例如「高频」「敏感」「新词」）；同一 query 可以放进不同层。
- `patrolTask.create` 接收 `{ name, connectorId, layers, intervalMinutes?, ruleConfig?, llmJudge?, sampleSize?, llmThreshold? }`：
  - `layers` 至少一项，任务执行这些层的并集；**跨层重复 query 在 M4 不去重**（会占两个名额，case 去重兜底）。
  - `connectorId` 必须属于当前租户，否则 `400 invalid_params`；连接器被删除后任务仍保留，run 会记录 query 错误。
  - `intervalMinutes` 是分钟整数且 ≥ 5，默认 60。调度粒度由 dispatcher cron 决定（5 分钟），M4 不解析 cron 表达式。
  - `ruleConfig` 为 `{ zeroResults?, resultCountDropPct?, categoryConcentrationPct? }`；未设置数值规则即关闭，`zeroResults` 默认开启（仅显式 `false` 关闭）。
  - `llmJudge` 默认 `false`；`sampleSize` 1–20（默认 10）；`llmThreshold` 1–3（默认 2，0–3 分制下「平均分 < 阈值」判低相关）。
  - `enabled` 默认 `true`；新建任务首次 `nextRunAt = now + intervalMinutes`。
- `patrolTask.update` 支持部分更新。禁用会清空 `nextRunAt`；重新启用或修改 `intervalMinutes` 会从当前时间重新计时。
- `patrolTask.run` 是「立即运行」：无论任务是否 `enabled` 都直接投递队列，且不改变既有 `nextRunAt`。

### 调度与队列语义

- `wrangler.toml` 声明两条 cron：`23 * * * *`（快照保留）与 `*/5 * * * *`（巡检 dispatcher）。dispatcher 只挑 `enabled = true` 且 `nextRunAt IS NULL OR nextRunAt <= now` 的任务。
- **先推进、再入队**：dispatcher 在入队前把任务的 `nextRunAt` 推到 `now + intervalMinutes`。cron tick 重叠时，后到的 tick 已经看不到该任务，避免重复派发；入队失败只记日志，等下一个间隔。
- 队列 `case-patrol`：producer binding `CASE_PATROL`，consumer `max_batch_size = 10`、`max_retries = 3`。dispatcher 和 `patrolTask.run` 投递相同的 `{ taskId, tenantId }` 消息。
- 消费者对不存在/已删除的任务 ack 跳过且不写 run；**不复查 `enabled`**——cron 的 enabled 过滤在 dispatcher，手动 run 是显式人类意图，必须执行。
- 每条消息创建一条 `patrol_runs`（`running` → `completed` / `failed`），完成后更新任务 `lastRunAt`。单 query 的抓取/映射错误被隔离并计入 `stats.errors`；意外错误把 run 标记 `failed` 并让队列按 `max_retries` 重试。
- run 统计写入 `patrol_runs.stats`：`{ queries, hits, casesCreated, deduped, errors, llmError?, truncated? }`。M4 没有 run 历史页面或动作，`/patrol` 页面展示最近 `patrol_hits`；排查 run 统计可直接查本地/远程 D1 的 `patrol_runs`。

本地手动触发 dispatcher（`wrangler dev` 不自动跑 cron）：

```bash
curl -X POST "http://localhost:8787/cdn-cgi/local/explorer/api/local/scheduled?worker=caseloop" \
  -H 'content-type: application/json' \
  -d '{"cron":"*/5 * * * *"}'
```

### 规则清单

规则引擎是纯函数，只依赖本次快照与同一分组上一份 patrol 快照（租户 + connector + query，且无 `caseId`）：

| 规则 | 触发条件 | 说明 |
| --- | --- | --- |
| `zero_results` | 当前结果数为 0 | 默认开启；`ruleConfig.zeroResults === false` 才关闭 |
| `result_count_drop` | 相对上一份快照结果数下降 ≥ `resultCountDropPct` | 首次运行没有基线时跳过，避免误报；上一份为空也不判 |
| `category_concentration` | 有类目 item ≥ 3 时，最大类目占比 ≥ `categoryConcentrationPct` | 分母是有类目的 item；不足 3 条或无类目不判 |
| `llm_low_relevance` | LLM 对抽样 item 的 0–3 分平均分 < `llmThreshold` | 仅在 `llmJudge = true` 且有可用 provider 时执行 |

命中 `detail` 为中文并带具体数值。同一 query 的多条规则命中会分别写入 `patrol_hits`，并作为一组证据进入 case 时间线。

### 命中、开 case 与 trust confirm

- 消费者先把命中写入 `patrol_hits`（`caseId` 初始为 `null`），再对注册动作 `patrol.openCase` resolve 租户 trust：
  - `auto`：调用 `patrol.openCase`（case `source = "patrol"`），复用 `case.create` 的去重——同 query 存在未关闭 case 时不新建，只在既有 case 追加 `evidence { patrol: true, hits, snapshotId }`；新 case 照常投递 `case-enrich` 补全。写入后把本 query 的 hits 回填 `caseId`。
  - `confirm`：**只保留 hits，`caseId` 保持 `null`，不创建 case**；`/patrol` 页面显示「待人工确认」。
- `patrol.openCase` 的 `trustDefault` 是 `auto`，可在 `/admin/trust` 改成 `confirm`。`dispatchAction` 的 trust 检查只针对 token actor；队列消费者是系统 Actor，必须在调用 `patrol.openCase` 前自行 `resolveTrust`——这是有意设计，不是权限旁路。
- 命中 case 的 severity：含 `llm_low_relevance` 为 `high`，否则 `medium`。描述优先用 LLM 生成；LLM 不可用时回退为「query：命中详情」模板。

### LLM 判定与降级

- `llmJudge = true` 时，消费者取该租户 `purpose = "patrol"` 且 `enabled = true` 的最早创建 provider；对每条 query 的前 `sampleSize` 条 item 逐条打 0–3 分，平均分低于 `llmThreshold` 追加 `llm_low_relevance`。
- LLM 只参与判定与描述，不阻塞规则：provider 未配置、调用失败、超时、返回非 JSON 或 zod 校验失败时，消费者记录 `stats.llmError` 并继续处理剩余 query。规则 hits 不丢，run 仍可 `completed`，描述回退模板。
- `llmError` 取值：`llm_not_configured`（无可用 provider/binding）、`llm_call_failed`（网络、超时、非 200、空内容）、`llm_bad_response`（输出未通过 zod）。它们是 **run 统计**，不是动作错误信封。
- 一次 run 内出现 LLM 错误后，后续 query 不再重试 LLM（避免每条 query 都等一次超时），规则检查继续。

### 盲区与上限（Review Focus 5）

- **结果数骤降的饱和盲区**：快照最多保留 20 条 item。上一轮 >20、当前 ≤20 时，`result_count_drop` 只能按快照里的 20 条计算，真实降幅不可见。规则比较的是快照实际条数，不是搜索引擎报告的总命中数。
- **单 run 的 query 上限**：每个 run 最多执行 100 条池内 query（按创建时间正序）；超出部分不执行，`stats.truncated` 记录超出数量。M4 固定取最旧的 100 条，新加入的 query 可能长期轮不到；需要缩小层或拆分任务。
- 这两项是 M4 的已知取舍：结果通过 run stats 暴露，便于后续里程碑改为分页/自适应调度。

## LLM Provider 配置（M4）

`llm_providers` 是租户级实体，按用途配置。M4 消费 `purpose = "patrol"`，M5 消费 `purpose = "attribution"`；`description` 仍预留给后续描述链路。每类用途各取该租户最早创建的 enabled provider。

| 字段 | 说明 |
| --- | --- |
| `name` | 展示名 |
| `purpose` | `patrol` / `attribution` / `description`；消费者按用途选最早的 enabled 行 |
| `type` | `openai_compat` 或 `workers_ai` |
| `baseUrl` | `openai_compat` 必填；请求 `POST {baseUrl}/chat/completions`（自动去掉尾部 `/`） |
| `model` | 模型名；`workers_ai` 填 Workers AI 模型（如 `@cf/...`） |
| `apiKey` | 可选。存在时与连接器凭据一样用 `CREDENTIAL_KEY` 做 AES-256-GCM 加密；API 只返回 `hasApiKey`，不回明文 |
| `enabled` | 消费者只选 enabled 的行；禁用不会删除配置 |

- `openai_compat` 要求上游兼容 OpenAI chat completions，并接受 `response_format: { type: "json_object" }`。无 `apiKey` 时不发送 `Authorization` 头。
- `workers_ai` 不使用 `baseUrl`，通过 Worker 的 `AI` binding 调用 `model`。本地 `wrangler dev` 的 `AI` binding 是 remote 模式，即使本地开发也会连接 Cloudflare（可能产生用量）；只验证 `openai_compat` 时可用本地 stub，不需要 Workers AI 账号。
- `llmProvider.create/update/delete/test` 仅 `tenant_admin`；`llmProvider.list` 对三种角色开放。`llmProvider.update` 省略 `apiKey` 时保留既有密文；提供新值则直接加密替换，不尝试解密旧值。
- `llmProvider.test` 发送一次最小 chat completion（`max_tokens: 8`），成功返回 `{ ok: true }`；任何失败返回 `502 {"error":"llm_call_failed"}`，不回显凭据或上游响应体。其余动作错误沿用统一信封：`400 invalid_params`、`403 forbidden`、`404 not_found`、`503 encryption_not_configured`（`CREDENTIAL_KEY` 缺失/畸形时）。
- Web 入口 `/admin/llm-providers`：列表（名称 / 用途 / 类型 / 模型 / enabled / hasApiKey）、创建与编辑（`openai_compat` 显示 `baseUrl` + `apiKey`，`workers_ai` 只填模型）、删除与「测试」按钮。

## 归因 Agent 与 Playbook（M5）

M5 把「归因」接成自动管线：case 进入 `triaged` 时自动执行租户 playbook，产出「类目 + 置信度 + 假设 + 证据」的结构化提案；人类只做确认或拒绝。归因不定案自动化——`case.confirmAttribution` / `case.rejectAttribution` 的 `trustDefault` 是 `confirm`，Bearer token 默认不能替人裁决。

### 触发、队列与 run 记录

- **自动入队的唯一路径**是 `case.transition` 进入 `triaged`（`new → triaged`、`reopened → triaged` 与手动回退 `attributed → triaged`）。`case.rejectAttribution` 自身把 `attributed` 拉回 `triaged` 但**不入队**——拒绝后由人决定何时用 `attribution.run` 重跑，避免自动死循环。
- `attribution.run` 只接受 `triaged` case（其他状态 `400 invalid_params`）；手动 run 不改变 case 状态，只产生新提案。
- 队列 `case-attribution`：producer binding `CASE_ATTRIBUTION`，consumer `max_batch_size = 10`、`max_retries = 3`。`wrangler dev` 自动模拟消费。
- 消费者执行前复查 case 仍在 `triaged`，否则 ack 跳过且不写 run；至少一次投递语义下重复消息可能产生多个 `proposed` 行，旧行保留为历史。
- 每次执行写一条 `attribution_runs`（`running` → `completed` / `failed`），`steps` JSON 记录每个证据步骤的 `completed` / `skipped` / `failed` 与原因，`llmError` 记录 LLM 错误码，`attributionId` 记录产出的提案。`case.get` 的 `latestAttributionRun` 只返回 `{ id, status, llmError, createdAt }` 摘要；完整 steps 可查 D1，M5 没有 run 历史动作或页面。

### 默认 Playbook 与步骤类型

一个租户一个默认 playbook（首次读取时懒种子，名称「默认 playbook」），`playbook.get` 对三种角色开放，`playbook.update` 仅 `tenant_admin`，且只允许修改 `steps`。v1 内置步骤：

| 步骤类型 | 产出证据 | 跳过条件 |
| --- | --- | --- |
| `latest_snapshot` | 每个快照分组的最新结果列表（截断至 20 条） | case 无可用快照 |
| `snapshot_diff` | 与同分组前一份快照的新增 / 消失 / 序变 | 同分组快照不足两条 |
| `query_features` | query 长度、特殊字符、最新快照的类目 Top 5 | 无（总能产出） |
| `case_history` | 时间线摘要、状态/严重度/复发次数、历史归因（含拒绝理由） | 无历史事件且无历史归因 |
| `llm_hypothesis` | `{category, confidence, hypothesis, evidenceRefs}` | 固定最后一步；无证据或 LLM 不可用则 run 失败 |

- 每个 step 可在租户 playbook 里 `enabled: false`；`llm_hypothesis` 必须存在、启用且为最后一步，否则 `playbook.update` 返回 `400 invalid_params`。
- **证据集口径**：本 case 的快照 **∪** 同租户同 query 的 case-less patrol 快照，按 `(connectorId, query)` 分组；每组取最新与前一 snapshot 做 diff。`attributions.evidence` 存解析后的自包含 `{ refs, steps }`，不依赖 run 行存留。
- 单个证据步骤业务失败只把该步记 `failed`，run 继续；前置条件不满足的步骤记 `skipped` 及中文原因。所有证据步骤都跳过或失败时不调用 LLM，run 记 `failed`（无证据基础不产出假设）。

### LLM 假设与降级

- 消费者取该租户 `purpose = "attribution"` 且 enabled 的最早 provider；prompt 的 system 声明七类目与输出 schema，query / 描述 / 严重度 / 步骤证据全部以围栏 JSON 代码块作为不可信数据传入，输出经 zod 严格校验。
- 失败分类沿用 M4：`llm_not_configured`（无 provider / binding / 凭据不可用）、`llm_call_failed`（网络、超时、非 200、空内容）、`llm_bad_response`（输出未通过 zod）。
- 任一 LLM 失败：run 记 `failed` + `llmError`，时间线追加 `evidence { type: "attribution_failed", reason, runId, llmError? }`，**case 状态不动**、不写空提案；人可以手动归因或稍后重跑。

### 动作与读取模型

| 动作 | 角色 | trustDefault | 说明 |
| --- | --- | --- | --- |
| `case.submitAttribution` | member / admin | auto | 追加人类提案（`proposedBy: "human"`，confidence 可空）；任何状态都可记录历史 |
| `case.confirmAttribution` | member / admin | **confirm** | 确认该 case 最新的 proposed 提案；`triaged → attributed`，设置 `currentAttributionId` |
| `case.rejectAttribution` | member / admin | **confirm** | 理由必填；`triaged` 上拒绝提案不改变状态，`attributed` 上拒绝当前归因回到 `triaged` |
| `attribution.run` | member / admin | auto | 手动触发 / 重跑；仅限 `triaged` |
| `attribution.list` | 三角色 | auto | 该 case 的归因历史，新的在前 |

- `case.get` 的 `pendingAttribution` 是最新 proposed 行（与 `currentAttributionId` 独立），`currentAttribution` 仍只在 confirm 后出现。
- 手动路径：`case.submitAttribution` 追加人类假设，再 `case.confirmAttribution` 确认最新提案；确认的语义与 Agent 提案一致。
- Web 入口在 case 详情页：当前假设（类目 badge + 置信度 + 假设文本 + 证据列表）、确认 / 拒绝（理由弹窗）/ 重新运行按钮、历史归因折叠列表与最近失败原因；`/cases` 增加「待归因」过滤（`status=triaged`）。viewer 只读。

## Trust 策略与 Token 权限范围

### Trust 策略（谁需要人类确认）

Trust 策略回答「这个动作是否必须由人类执行」。有效值 = 租户覆盖行 ?? 动作的 `trustDefault`，不为单个动作做更复杂的策略引擎。

- 覆盖表为 `trust_policies(tenantId, action, trust)`，`trust` 取 `auto` / `confirm`；`trust.list` 返回每个动作的默认值、当前有效值与是否被覆盖，`trust.set` 仅 `tenant_admin` 可调用且 action 必须已注册。
- **强制点**：`dispatchAction` 在权限与 scope 检查之后执行。actor 为 Bearer token 且有效 trust 为 `confirm` → `403 trust_requires_human`。人类 session 不受 trust 限制。
- Web 入口：`/admin/trust` 导航仅 `tenant_admin` 可见；其他角色可直接访问该路由但页面只读。管理员可按动作列出当前策略并下拉切换 `auto` / `confirm`（`trust.set` 仅 `tenant_admin`）；`trust.list` 对三种角色开放。
- 默认值：只有下表动作默认 `confirm`，其余动作默认 `auto`。

| 默认 `confirm` 的动作 | 原因 |
| --- | --- |
| `token.create`、`token.revoke` | 凭证签发与吊销 |
| `member.invite`、`member.resetPassword`、`member.disable` | 成员与账号安全 |
| `case.confirmAttribution`、`case.rejectAttribution` | 归因裁决（M5：确认/拒绝 Agent 或人类提案，默认必须人类执行） |

> 设计取舍：`token.create` 等动作同时是 session-only，token actor 本来就会被 `403 session_required` 拦住；trust 默认值仍标为 `confirm`，以便未来放宽 session-only 时保留人类确认语义。

### Token scopes（Token 能调用哪些动作）

`api_tokens.scopes` 是 JSON 字符串数组，**nullable**：

- `NULL`（M1 已发 token / 创建时未指定）视为 `["*"]`，允许全部动作，保持向后兼容。
- `"*"`：允许全部动作。
- `"case.*"`：命名空间前缀匹配，允许所有 `case.` 开头的动作。
- `"case.list"`：精确匹配单个动作。

不匹配 → `403 token_scope_denied`。检查顺序先于 trust：先判断「这个凭证能不能调这个动作」，再判断「这个动作要不要人类」。合法的 scope 形如 `*`、`<namespace>.*`、`<namespace>.<action>`；命名空间允许大小写混用（如 `patrolTask.*`、`llmProvider.create`），因此 camelCase 动作族同样可以授权。

在 Web UI 的「访问令牌」页创建 token 时可用逗号分隔输入 scopes（留空 = 全部）；API 调用 `token.create` 时传 `{"scopes":["case.*"]}`，`token.list` 回读规范化后的数组。`token.create` / `token.list` / `token.revoke` 本身是 session-only 动作，不能用一个 API token 去管理另一个 API token。

## MCP Server

`packages/mcp` 是私有 workspace 包，**不能用 `npx` 从 npm 安装**；请先构建，再让 MCP 客户端用 `node` 直接启动 `dist/index.js`。

```bash
pnpm --filter ./packages/mcp build
# 产物：packages/mcp/dist/index.js
```

先在 Web UI 的「访问令牌」页创建 API token（明文只显示一次，前缀 `cl_`，格式 `^cl_[0-9a-f]{64}$`）。然后配置 Claude Code / Cursor：

```json
{
  "mcpServers": {
    "caseloop": {
      "command": "node",
      "args": ["<绝对路径>/packages/mcp/dist/index.js"],
      "env": {
        "CASELOOP_BASE_URL": "http://localhost:8787",
        "CASELOOP_API_TOKEN": "cl_<64 个小写十六进制字符>"
      }
    }
  }
}
```

- MCP server 启动时读取 `GET /api/actions/meta`，把每个动作注册为工具：`cl_<动作名>`，点号转下划线，例如 `cl_case_list`、`cl_snapshot_capture`。M5 共 44 个工具（M4 的 40 个 + `attribution.run` / `attribution.list` / `playbook.get` / `playbook.update`；M2 的归因三动作在 M5 原地适配）。外部 Agent 可以拉取待归因列表、跑归因、确认/拒绝，规格 :89 的「远程操作员」场景在 M5 完整成立。
- MCP 使用 Bearer token，因此同样受 token scopes 与 trust 策略约束：token 没有对应 scope → `403 token_scope_denied`；调用默认 `confirm` 的动作 → `403 trust_requires_human`。需要 Agent 执行 confirm 类动作时，由管理员在 `/admin/trust` 把该动作改为 `auto`。
- 注意：`cl_token_create` / `cl_token_list` / `cl_token_revoke` 是 session-only 动作；通过 Bearer API token 调用会返回 `403 session_required`，请在 Web UI 的「访问令牌」页创建/管理 token。
- 可选 `CASELOOP_TIMEOUT_MS`，默认 `10000`。
- worker 错误按 M1 envelope 映射为 `error: <code> (HTTP <status>)`；传输超时为 `error: timeout`。token 永远不会出现在错误信息中。
- 也可以直接在终端运行 `CASELOOP_BASE_URL=... CASELOOP_API_TOKEN=... node packages/mcp/dist/index.js`，它会等待 stdin 上的 MCP JSON-RPC 消息。

## 动作清单（M5）

所有动作都可经 `POST /api/actions/:name` 调用；MCP 工具名为 `cl_` + 名称中的点号替换为下划线。下表是 M5 结束时注册的全部动作（共 44 个，含 M1 的令牌/成员、M2 的 case/连接器/快照、M3 的 trust、M4 的巡检与 LLM Provider、M5 的归因与 Playbook 动作）。

| 领域 | 动作 |
| --- | --- |
| 令牌 | `token.create`、`token.list`、`token.revoke` |
| 成员 | `member.invite`、`member.list`、`member.resetPassword`、`member.disable` |
| Case | `case.create`、`case.list`、`case.get`、`case.transition` |
| 归因 | `case.submitAttribution`、`case.confirmAttribution`、`case.rejectAttribution`、`attribution.run`、`attribution.list` |
| 连接器 | `connector.create`、`connector.list`、`connector.update`、`connector.delete`、`connector.test` |
| 快照 | `snapshot.capture`、`snapshot.list`、`snapshot.get` |
| Trust | `trust.list`、`trust.set` |
| 巡检 | `patrol.openCase`、`patrolQuery.create`、`patrolQuery.list`、`patrolQuery.delete`、`patrolTask.create`、`patrolTask.list`、`patrolTask.get`、`patrolTask.update`、`patrolTask.delete`、`patrolTask.run`、`patrolHit.list` |
| LLM Provider | `llmProvider.create`、`llmProvider.list`、`llmProvider.update`、`llmProvider.delete`、`llmProvider.test` |
| Playbook | `playbook.get`、`playbook.update` |

## 部署

首次上线时，先创建补全、巡检与归因三个队列，再在 Worker 部署完成后、开始使用连接器之前，写入生产凭据加密 key（不要复用本地 key）：

```bash
pnpm --filter worker exec wrangler queues create case-enrich
pnpm --filter worker exec wrangler queues create case-patrol
pnpm --filter worker exec wrangler queues create case-attribution
pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY
# 粘贴 64 位 hex 或 44 位 base64 的 32 字节 key
```

生产部署按「先迁移、再构建、最后发布」的顺序执行，保证代码与 schema 一起上线：

```bash
pnpm --filter worker run deploy
# 等价于：
# bash packages/worker/scripts/deploy.sh
```

`packages/worker/scripts/deploy.sh` 依次执行：

1. `wrangler d1 migrations apply DB --remote` —— 远程 D1 迁移必须先于新代码；
2. `pnpm --filter web build` —— 构建前端，产物由 `ASSETS` binding 一并上传；
3. `wrangler deploy` —— 发布 Worker 与静态资源。

手动执行上述三条命令效果相同。部署前请确认 `packages/worker/wrangler.toml` 中已填入真实的 D1 / KV id、`case-enrich` / `case-patrol` / `case-attribution` 队列已创建，并已 `wrangler login`（CI 中则使用 API token）。`wrangler deploy` 会同时注册 `[triggers] crons = ["23 * * * *", "*/5 * * * *"]`（快照保留 + 巡检 dispatcher）与三个队列的消费者；cron 触发器随 `wrangler deploy` 应用，无需手动创建，但部署账号必须有权注册 trigger。`AI` binding 也在同一次部署中生效（未使用 `workers_ai` provider 时不会被调用）。

> `CREDENTIAL_KEY` 轮换不会自动重加密既有连接器。轮换后旧 `authConfig` 无法解密，连接器列表/测试会返回 `503 encryption_not_configured`，因此设置页也无法正常加载列表；轮换前应规划好重新录入凭据（或按已有 id 通过 `connector.update` 重新保存），不要在未备份凭据的情况下直接轮换。

### 资源清单

| 资源 | 绑定 / 名称 | 用途 | 创建方式 |
| --- | --- | --- | --- |
| D1 数据库 | `DB` / `caseloop-db` | 业务数据（Drizzle ORM，迁移在 `packages/core/drizzle`） | `wrangler d1 create caseloop-db` |
| KV namespace | `SESSIONS` | 登录会话（7 天滑动过期） | `wrangler kv namespace create SESSIONS` |
| Queue | `CASE_ENRICH` / `case-enrich` | 补全 Agent 消息（`case.create` 生产，消费者异步抓快照） | `wrangler queues create case-enrich` |
| Queue | `CASE_PATROL` / `case-patrol` | 巡检消息（`*/5` dispatcher 与 `patrolTask.run` 生产） | `wrangler queues create case-patrol` |
| Queue | `CASE_ATTRIBUTION` / `case-attribution` | 归因消息（`case.transition` 进入 `triaged` 与 `attribution.run` 生产） | `wrangler queues create case-attribution` |
| Workers AI | `AI` | `workers_ai` 类型的 LLM provider（可选，未配置时不调用） | `wrangler.toml` 的 `[ai]`，部署时自动生效 |
| Workers Assets | `ASSETS` | `packages/web/dist` 静态资源 | `wrangler.toml` 已声明，部署时自动上传 |
| Cron Trigger | `23 * * * *` | 快照保留清理（每分组保留 10 份） | `wrangler.toml` 的 `[triggers]`，部署时自动注册 |
| Cron Trigger | `*/5 * * * *` | 巡检 dispatcher（扫描到期 `patrol_tasks` 并入队） | `wrangler.toml` 的 `[triggers]`，部署时自动注册 |
| Secret | `CREDENTIAL_KEY` | AES-256-GCM 加密连接器凭据与 LLM provider apiKey | `pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY` |

### CI 自动部署

`.github/workflows/ci.yml` 的 `deploy` job 在以下条件同时满足时运行：

- 推送的是 **tag**（如 `v0.1.0`），普通分支 push / PR 不部署；
- 仓库配置了 secrets `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。缺失时 job 会打印提示并跳过部署，不会让 CI 变红。

部署 job 复用 `packages/worker/scripts/deploy.sh`，因此同样保证远程迁移在 `wrangler deploy` 之前执行，且只有 `test` / `build-web` 均通过后才会运行。

> 首次带 tag 自动部署前，需先手动创建 `case-enrich`、`case-patrol` 与 `case-attribution` 三个队列（`pnpm --filter worker exec wrangler queues create case-enrich`、`pnpm --filter worker exec wrangler queues create case-patrol`、`pnpm --filter worker exec wrangler queues create case-attribution`）；`deploy.sh` 只做迁移、构建与发布，不会创建队列。cron trigger 与 `AI` binding 由 `wrangler deploy` 应用，不需要手动创建。

发版示例：

```bash
git tag v0.1.0
git push origin v0.1.0
```

## 开发与验证

```bash
pnpm -r test                                                   # worker + web + mcp 全量测试
pnpm --filter web build                                        # 前端产物
pnpm --filter ./packages/mcp build                             # MCP 产物 (dist/index.js)
pnpm --filter worker exec wrangler deploy --dry-run            # 检查 worker 打包与 bindings
```

## 本地端到端走查（M3 验收）

按顺序走一遍可以覆盖 M3 的被动上报、补全 Agent、trust 与 scopes 主路径（实际命令与输出摘要见 [docs/2026-12-05-m3-walkthrough.md](docs/2026-12-05-m3-walkthrough.md)）：

1. 启动 `pnpm --filter worker dev` 与 `pnpm --filter web dev`，打开 <http://localhost:5173>；`/setup` 创建首个管理员。
2. 「连接器」页新建一个 Generic REST 连接器（没有外部搜索源时可用返回 `{"data":[{"id":"sku-1","title":"..."}]}` 的本地 stub），保存后点「测试」应看到 `ok`、条目数与样本。补全 Agent 会使用租户最早创建的连接器。
3. 「访问令牌」页创建两个 token：一个不限 scopes（用于 webhook），一个 scopes 填 `case.*`（用于验证 scope/trust）。
4. 打开 `/report` 提交一个 query。创建成功后跳转详情页；几秒内刷新，时间线应出现 `snapshot`（`trigger: "enrichment"`）与 `evidence`（`type: "enrichment"`，含 `itemCount`）事件。没有连接器时应出现 `type: "enrichment_failed"` 事件。
5. 用 webhook 再上报一个 query：

   ```bash
   curl -X POST http://localhost:8787/api/webhooks/report \
     -H "authorization: Bearer cl_<token>" \
     -H 'content-type: application/json' \
     -d '{"query":"蓝牙耳机 延迟","severity":"high"}'
   # → 201 {"caseId":"..."}
   ```

   进入该 case 详情，`source` 应为 `webhook`，补全事件与步骤 4 一致。

6. 用 `case.*` scoped token 调 `connector.create` → 应返回 `403 token_scope_denied`；调 `case.list` 应成功。
7. 用同一 scoped token 对一个已迁移到 `triaged`、已有归因提案的 case 调 `case.confirmAttribution` → 默认应返回 `403 trust_requires_human`。在 `/admin/trust` 把 `case.confirmAttribution` 切到 `auto` 后重试 → 成功并进入 `attributed`；切回 `confirm` 后再次确认会被拒绝。
8. 按上文构建并配置 MCP，调用 `cl_case_list` 确认返回台账数据；`cl_trust_list` 应返回动作的默认值与当前覆盖状态（M3 验收时为 24 个，M4 为 40 个，M5 为 44 个）。

## 本地端到端走查（M4 验收）

按顺序走一遍可以覆盖 M4 的 provider、分层 query 池、dispatcher/手动 run、规则命中、开 case 与 trust confirm、LLM 降级（实际命令与输出摘要见 [docs/2026-12-06-m4-walkthrough.md](docs/2026-12-06-m4-walkthrough.md)）：

1. 启动 `pnpm --filter worker dev`（本地 D1/KV/Queue/ASSETS）与 `pnpm --filter web dev`，`/setup` 创建首个管理员。
2. 「连接器」页新建 Generic REST 连接器，指向本地搜索 stub（返回 `{"data":[...]}`）；点「测试」确认 `ok`、条目数与样本。
3. `/admin/llm-providers` 新建 `purpose = "patrol"` 的 provider：有 OpenAI 兼容上游时填 `baseUrl`、`model`、`apiKey`；也可以选 `workers_ai` 只填模型（需要 `AI` binding）。设置页的「测试」按钮调用 `llmProvider.test`。
4. `/patrol` 添加分层 query（例如 `layers = ["core"]`），新建巡检任务：选择连接器与层、设置 `intervalMinutes`（≥5）、按需打开 `zeroResults` / `resultCountDropPct` / `categoryConcentrationPct`，以及 `llmJudge`、`sampleSize`、`llmThreshold`。
5. 点任务行「立即运行」（`patrolTask.run`）。几秒后最近命中出现 `patrolHit.list` 记录；命中开启 case 时链接到 case 详情，case `source = "patrol"`，时间线含 `evidence {patrol:true,hits,snapshotId}` 与补全事件。run 统计可在 D1 `patrol_runs.stats` 查看。
6. 在 `/admin/trust` 把 `patrol.openCase` 改为 `confirm` 后再次运行：新 hit 的 `caseId` 为 `null`，页面显示「待人工确认」，不创建 case；切回 `auto` 恢复自动开 case（同 query 未关闭 case 走去重）。
7. LLM 降级：禁用 provider 或删掉 provider 后运行 `llmJudge = true` 的任务——规则命中与 case 创建照常，run 的 `stats.llmError` 为 `llm_not_configured`；把 provider 指向上游错误地址时同理（`llm_call_failed`），描述回退模板。
8. 本地验证 dispatcher：把某个任务的 `next_run_at` 置为过去，再调用一次 `*/5 * * * *` 的本地 scheduled 端点（见「巡检引擎」），应产生一条 run；立即再调用一次不应重复派发。

> 本次验收曾发现 `openai_compat` 的 LLM HTTP 调用在 workerd 下触发 `Illegal invocation`（详见 [M4 走查记录](docs/2026-12-06-m4-walkthrough.md) 的 concern 一节）；**该问题已修复**（commit `a068725`，复核证据见同文 §10）。provider 未配置或上游不可达时，步骤 3 的「测试」以及依赖 LLM 的评分/描述仍会返回或记录 `llm_call_failed`，规则与 case 链路不受影响。

## 本地端到端走查（M5 验收）

按顺序走一遍可以覆盖 M5 的自动归因、确认/拒绝、LLM 降级、手动归因、reopened 重归因与 playbook 配置（实际命令与输出摘要见 [docs/2026-12-07-m5-walkthrough.md](docs/2026-12-07-m5-walkthrough.md)）：

1. 启动 `pnpm --filter worker dev`（本地 D1/KV/Queue/ASSETS）与 `pnpm --filter web dev`，`/setup` 创建首个管理员；本地队列会自动消费 `case-enrich` / `case-patrol` / `case-attribution`。
2. 「连接器」页新建 Generic REST 连接器，指向本地搜索 stub；点「测试」确认 `ok`。
3. `/admin/llm-providers` 新建 `purpose = "attribution"` 的 provider（`openai_compat` 填 `baseUrl` / `model`，或 `workers_ai` 只填模型），点「测试」确认 `ok`。
4. 新建一个 case，等待补全快照；可在详情页多抓一份快照以便 `snapshot_diff` 有内容。把 case 从 `new` 迁移到 `triaged`。
5. 几秒后归因卡片出现 `pendingAttribution`（类目、置信度、假设、证据列表），时间线有 `attribution` 事件；点「确认」后 case 进入 `attributed`，`currentAttributionId` 指向该提案。
6. 再建一个 `triaged` case，等待提案后点「拒绝」并填写理由：状态保持 `triaged`、提案变 `rejected`、时间线出现理由；点「重新运行」（`attribution.run`）产生新提案。
7. 禁用 / 删除 `purpose = "attribution"` provider 后，把新 case 迁到 `triaged`：`latestAttributionRun.status = "failed"`、`llmError = "llm_not_configured"`，时间线出现 `attribution_failed`，case 状态不动、无空提案。
8. 手动归因：在 `triaged` case 上提交人类假设（`case.submitAttribution`），再确认最新提案（`case.confirmAttribution`）→ `attributed`。
9. 把已归因的 case 依次迁移 `attributed → fixing → pending_regression → closed → reopened → triaged`：`reopened` 时 `currentAttributionId` 还在，进入 `triaged` 后被清空，旧归因保留为历史，并自动重跑产生新提案。
10. 用 `playbook.get` / `playbook.update` 关闭某个证据步骤（例如 `snapshot_diff`）后重跑：该步骤不再出现在 `attributions.evidence.steps`；禁用 `llm_hypothesis` 会被 `400 invalid_params` 拒绝。

## 已知限制

- **重置密码不会吊销已登录会话**：`member.resetPassword` 只更新密码哈希，现有会话最多仍可存活 7 天（会话 TTL）。尚未实现按用户的 session versioning，留待后续里程碑。
- **M3 补全 Agent 不调用 LLM**：只重放 query 抓取快照并写入证据事件；自动归因已由 M5 的归因 Agent 独立承担，补全本身仍不调用 LLM。
- **补全只选一个连接器**：消费者固定使用租户最早创建的连接器（`ORDER BY createdAt ASC LIMIT 1`），不做多连接器编排。
- **上报后的快照是异步的**：`/report` 创建成功后立即跳转详情页，补全事件可能在几秒后才出现；无连接器时时间线记录 `enrichment_failed`，不会重试。
- **Webhook 没有独立 token 类型**：复用 Bearer API token 与 scopes/trust，而不是另建一套 webhook 凭证。
- **LLM 用途仍有限**：M4 消费者用 `purpose = "patrol"`，M5 消费者用 `purpose = "attribution"`；`description` 仍预留给后续描述链路。
- **巡检没有 run 历史页/动作**：run 状态与统计写入 `patrol_runs`（含 `llmError`、`truncated`），但 M4 只提供 `patrolHit.list` 与 `/patrol` 的最近命中；run 历史需直接查 D1。
- **归因只有单 playbook、无真实诊断端点**：v1 一个租户一个默认 playbook，只支持开关内置证据步骤；「换分词重放」「同义词命中查询」等真实诊断端点作为未来步骤类型预留，M5 不实现，也没有 playbook 编辑页面（用 `playbook.get/update` 或 MCP 配置）。
- **归因必须有 LLM**：没有可用的 `purpose = "attribution"` provider 时 run 直接 failed，不产出空提案；这是有意的确定性语义（见「归因 Agent 与 Playbook」），不是降级为空结果。
- **没有归因 run 历史动作/页面**：`attribution_runs` 的完整 `steps` 只在 D1；`case.get` 只暴露最近一次 run 的摘要，`attribution.list` 只返回提案行。
- **手动提案可写在任意状态**：`case.submitAttribution` 不限制 case 状态（用于记录历史判断），但只有 `triaged` case 的提案可以通过 `case.confirmAttribution` 确认。
- **巡检固定取最旧的 100 条 query**：单 run 上限 `PATROL_QUERY_CAP = 100`，超出计入 `stats.truncated`；新 query 可能长期轮不到，需缩小层或拆分任务。快照 20 条上限还会让 `result_count_drop` 对 >20→≤20 的下降失明。
- **跨层重复 query 不去重**：同一 query 出现在任务选的多个层会重复抓取并占两个 cap 名额；case 去重兜底，但快照/命中会重复。
- **自动回归验证在后续里程碑**：状态机已包含 `pending_regression → fixing` 的边，`case.transition` 可手动操作；自动回归执行（M6）不在 M4/M5，巡检引擎自 M4 起、归因自 M5 起可用。

## 与 QueryJudge 的关系

CaseLoop 是 QueryJudge（搜索相关性测评系统，本仓库同一工作区中的 `../RelevanceEvaluation`）的姊妹项目，两者互补而非替代：

- **QueryJudge** 回答「整体相关性好不好」：组织双盲双评、仲裁、LLM 评分员与 NDCG 指标回归，面向离线测评轮次。
- **CaseLoop** 回答「这几个具体 badcase 修没修好、为什么坏、会不会复发」：面向具体 case 的状态机、归因证据、快照对比与回归验证。

两者共享同一套技术选型与安全模式（pnpm monorepo、Cloudflare Workers + Hono、D1 + Drizzle、KV 会话、多租户行级隔离、AGPL v3）。M6 将提供可选的 QueryJudge 互通：在 CaseLoop 中发起针对某个 query 集的测评，把「修这个没把别的搞坏」的验证交给 QueryJudge；未配置 QueryJudge 实例时自动降级为仅做快照对比。

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL v3）** 发布，完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) 2026 CaseLoop contributors。

AGPL v3 要求：如果你修改本程序并通过网络向用户提供服务，必须向这些用户提供对应的完整源代码。详见许可证第 13 节。
