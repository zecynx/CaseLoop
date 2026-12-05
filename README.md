# SearchBadcase · 搜索 Badcase 闭环平台

面向电商搜索团队的开源 badcase 闭环平台：把散落在 IM 截图、客服工单和运营表格里的 badcase 收进同一个结构化台账，让「上报 → 归因 → 修复 → 验证 → 复发检测」这条链路可追溯、可回归。Agent 是产品的一等公民操作者——补全、巡检、归因、回归与人类使用同一套动作 API，能力对等由结构保证，而不是靠约定。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M2）**：M1 的 monorepo 脚手架、以命令层为中心的领域建模、多租户认证、Bearer API token、成员管理与审计日志已就绪；M2 新增 case 台账与 7 状态的状态机、结构化归因、搜索连接器（REST / Elasticsearch / Solr preset，凭据加密）、快照捕获/对比/保留，以及由动作注册表生成的 stdio MCP server。产品正式名称为 **CaseLoop**；UI 标题以及仓库与包名的重命名将在后续提交完成，因此当前界面与本 README 的旧章节仍显示 SearchBadcase 这一历史名称。当前没有在线 demo，按下方「快速开始」在本地或自己的 Cloudflare 账号运行。

## 产品定位

搜索团队的日常是「发现问题 → 归因 → 修复 → 验证」，但具体 badcase 的跟进往往依赖人工：没有状态机、没有结构化归因、没有回归验证，于是「上周修了这周又坏」反复发生。SearchBadcase 用一个多租户台账统一管理这些 badcase，把双通道入口（被动上报 + 主动巡检）汇入同一个 case 模型，并让 Agent 深度参与补全、巡检、归因和回归验证；人类在 Web UI 上点按钮与 Agent 调用 API/MCP 执行的是同一个领域动作。产品可自部署、可接入任意 REST / Elasticsearch / Solr 搜索源（M2 起），不与某一家公司的搜索架构强耦合。

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/worker/src/actions/registry.ts` 注册。每个动作声明：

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

任何状态变更都必须经过 `dispatchAction`（`packages/worker/src/actions/dispatch.ts`），顺序固定为 **解析 → zod 校验 → 权限 → handler → 审计**。路由层不允许绕过命令层直接写库：

```
Web UI (Vue) ─┐
              ├──▶ POST /api/actions/:name ──▶ dispatchAction ──▶ action handler
MCP (stdio) ──┘         （同一动作契约）              │
                                                      ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与 MCP 是同一动作层的两个客户端**。MCP 工具由 `GET /api/actions/meta` 的动作注册表生成，参数 schema 直接来自 zod，因此人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`sb_session` cookie，7 天滑动过期；cookie 名将在随后的重命名提交中调整）；Agent 使用 Bearer API token（`cl_…`，只存哈希）。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/worker` | Hono Worker API、命令层、D1 schema/迁移、KV 会话、审计、连接器、快照保留 Cron |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI：台账、详情、连接器设置 |
| `packages/mcp` | stdio MCP server：从动作注册表生成 `cl_*` 工具 |
| `docs` | 设计文档与实施计划 |

## 快速开始

前置：Node.js ≥ 20（Vite 7 实际要求 20.19+）、pnpm 10、[wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI 与 Cloudflare 账号。本地开发使用 Miniflare 模拟的 D1 / KV，平台本身不需要联网；连接器测试与快照会访问你配置的搜索 endpoint。

```bash
# 1. 安装依赖
pnpm install

# 2. 创建 Cloudflare 资源（一次性）
pnpm --filter worker exec wrangler d1 create searchbadcase      # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS # → id
```

把上一步输出的 id 回填到 `packages/worker/wrangler.toml`（`database_name` 保持与远程资源名一致）：

```toml
[[d1_databases]]
binding = "DB"
database_name = "searchbadcase"
database_id = "<d1 database_id>"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<kv namespace id>"
```

```bash
# 3. 应用本地迁移（D1 schema，包含 M2 的 cases / case_events / attributions / snapshots / search_connectors）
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

首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。

> **M2 只新增一个 secret：`CREDENTIAL_KEY`**。它用于 AES-256-GCM 加密连接器凭据（存储格式 `enc:v1:<base64(iv)>:<base64(ct+tag)>`，12 字节随机 IV），必须是 32 字节密钥：64 位 hex（`openssl rand -hex 32`）或 44 位 base64（`openssl rand -base64 32`）均可。本地开发写入 `.dev.vars`（模板见 `packages/worker/.dev.vars.example`），生产用 `pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY`。key 缺失或畸形时，连接器凭据相关操作（创建/更新/测试、快照捕获，以及已有连接器的列表）一律返回 `503 encryption_not_configured`（fail-closed）；key 材料不会出现在日志或 API 响应中。M1 没有 secret。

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
- 每次状态迁移都写入 `case_events` 时间线（`transition` / `attribution` / `evidence` / `snapshot` / `note`）；`case.get` 返回时间线与当前归因，详情页据此渲染。
- **去重**：同租户内 query 完全相同且存在未关闭 case（`status != closed`，`reopened` 算未关闭）时，`case.create` 不新建，返回既有 case 并附带 `deduped: true`，同时在其时间线追加一条 `evidence` 事件。
- `case.list` 支持按 `status` / `source` / `severity` 过滤，并使用与审计日志一致的游标分页（`nextCursor`）。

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
  curl -X POST "http://localhost:8787/cdn-cgi/local/explorer/api/local/scheduled?worker=searchbadcase" \
    -H 'content-type: application/json' \
    -d '{"cron":"23 * * * *"}'
  ```

  其中 `worker=searchbadcase` 对应 `wrangler.toml` 的 `name`（重命名提交后会同步调整）。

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

- MCP server 启动时读取 `GET /api/actions/meta`，把每个动作注册为工具：`cl_<动作名>`，点号转下划线，例如 `cl_case_list`、`cl_snapshot_capture`。M2 共 22 个工具。
- 注意：`cl_token_create` / `cl_token_list` / `cl_token_revoke` 是 session-only 动作；通过 Bearer API token 调用会返回 `403 session_required`，请在 Web UI 的「访问令牌」页创建/管理 token。
- 可选 `CASELOOP_TIMEOUT_MS`，默认 `10000`。
- worker 错误按 M1 envelope 映射为 `error: <code> (HTTP <status>)`；传输超时为 `error: timeout`。token 永远不会出现在错误信息中。
- 也可以直接在终端运行 `CASELOOP_BASE_URL=... CASELOOP_API_TOKEN=... node packages/mcp/dist/index.js`，它会等待 stdin 上的 MCP JSON-RPC 消息。

## 动作清单（M2）

所有动作都可经 `POST /api/actions/:name` 调用；MCP 工具名为 `cl_` + 名称中的点号替换为下划线。下表是 M2 结束时注册的全部动作（含 M1 的令牌/成员动作）。

| 领域 | 动作 |
| --- | --- |
| 令牌 | `token.create`、`token.list`、`token.revoke` |
| 成员 | `member.invite`、`member.list`、`member.resetPassword`、`member.disable` |
| Case | `case.create`、`case.list`、`case.get`、`case.transition` |
| 归因 | `case.submitAttribution`、`case.confirmAttribution`、`case.rejectAttribution` |
| 连接器 | `connector.create`、`connector.list`、`connector.update`、`connector.delete`、`connector.test` |
| 快照 | `snapshot.capture`、`snapshot.list`、`snapshot.get` |

## 部署

首次上线时，在 Worker 部署完成后、开始使用连接器之前，写入生产凭据加密 key（不要复用本地 key）：

```bash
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

手动执行上述三条命令效果相同。部署前请确认 `packages/worker/wrangler.toml` 中已填入真实的 D1 / KV id，并已 `wrangler login`（CI 中则使用 API token）。`wrangler deploy` 会同时注册 `[triggers] crons = ["23 * * * *"]` 的快照保留定时任务。

> `CREDENTIAL_KEY` 轮换不会自动重加密既有连接器。轮换后旧 `authConfig` 无法解密，连接器列表/测试会返回 `503 encryption_not_configured`，因此设置页也无法正常加载列表；轮换前应规划好重新录入凭据（或按已有 id 通过 `connector.update` 重新保存），不要在未备份凭据的情况下直接轮换。

### 资源清单

| 资源 | 绑定 / 名称 | 用途 | 创建方式 |
| --- | --- | --- | --- |
| D1 数据库 | `DB` / `searchbadcase` | 业务数据（Drizzle ORM，迁移在 `packages/worker/drizzle`） | `wrangler d1 create searchbadcase` |
| KV namespace | `SESSIONS` | 登录会话（7 天滑动过期） | `wrangler kv namespace create SESSIONS` |
| Workers Assets | `ASSETS` | `packages/web/dist` 静态资源 | `wrangler.toml` 已声明，部署时自动上传 |
| Cron Trigger | `23 * * * *` | 快照保留清理（每分组保留 10 份） | `wrangler.toml` 的 `[triggers]`，部署时自动注册 |
| Secret | `CREDENTIAL_KEY` | AES-256-GCM 加密连接器凭据 | `pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY` |

### CI 自动部署

`.github/workflows/ci.yml` 的 `deploy` job 在以下条件同时满足时运行：

- 推送的是 **tag**（如 `v0.1.0`），普通分支 push / PR 不部署；
- 仓库配置了 secrets `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。缺失时 job 会打印提示并跳过部署，不会让 CI 变红。

部署 job 复用 `packages/worker/scripts/deploy.sh`，因此同样保证远程迁移在 `wrangler deploy` 之前执行，且只有 `test` / `build-web` 均通过后才会运行。发版示例：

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

## 本地端到端走查（M2 验收）

按顺序走一遍可以覆盖 M2 的全部主路径：

1. 启动 `pnpm --filter worker dev` 与 `pnpm --filter web dev`，打开 <http://localhost:5173>。
2. `/setup` 创建首个管理员；在「访问令牌」页创建 token，复制只显示一次的 `cl_...`。
3. 「连接器」页新建一个 Generic REST 连接器：点 preset 预填，填 endpoint（任意返回 JSON 的搜索接口），保存后点「测试」，应看到 `ok`、条目数与样本。没有外部搜索源时，可用任意返回 `{"data":[{"id":"sku-1","title":"..."}]}` 的本地 HTTP stub。
4. 「台账」页新建 case；用相同 query 再建一次应提示去重并返回同一 case。进入详情页连续 capture 两次快照，第二份应显示 diff（added / removed / rankChanged）。
5. 先迁移 `new → triaged`，提交归因并确认 → `attributed`（`new` 状态下不能确认归因，确认按钮会被禁用），再依次迁移 `attributed → fixing → pending_regression → closed → reopened → triaged`；另测试「拒绝已确认归因」回到 `triaged`，以及非法迁移返回 `409 invalid_transition`。
6. 按上文构建并配置 MCP，调用 `cl_case_list`（可带 `status` 参数），确认返回台账数据；再用 `status` / `severity` 过滤验证 `case.list`。

## 已知限制

- **重置密码不会吊销已登录会话**：`member.resetPassword` 只更新密码哈希，现有会话最多仍可存活 7 天（会话 TTL）。M2 未实现按用户的 session versioning，留待后续里程碑。
- **回归验证动作在 M6**：状态机已包含 `pending_regression → fixing` 的边，`case.transition` 可手动操作；自动回归执行与判定不在 M2。
- **连接器删除暂无 UI 入口**：`connector.delete` 动作已可用，设置页只提供新建/编辑/测试；删除按钮留待 M3。
- **Webhook 入站、巡检、Agent 自动归因/回归属于 M3–M6**：M2 提供人工动作、状态机、连接器、快照与 MCP 通道。

## 与 QueryJudge 的关系

SearchBadcase 是 QueryJudge（搜索相关性测评系统，本仓库同一工作区中的 `../RelevanceEvaluation`）的姊妹项目，两者互补而非替代：

- **QueryJudge** 回答「整体相关性好不好」：组织双盲双评、仲裁、LLM 评分员与 NDCG 指标回归，面向离线测评轮次。
- **SearchBadcase** 回答「这几个具体 badcase 修没修好、为什么坏、会不会复发」：面向具体 case 的状态机、归因证据、快照对比与回归验证。

两者共享同一套技术选型与安全模式（pnpm monorepo、Cloudflare Workers + Hono、D1 + Drizzle、KV 会话、多租户行级隔离、AGPL v3）。M6 将提供可选的 QueryJudge 互通：在 SearchBadcase 中发起针对某个 query 集的测评，把「修这个没把别的搞坏」的验证交给 QueryJudge；未配置 QueryJudge 实例时自动降级为仅做快照对比。

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL v3）** 发布，完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) 2026 SearchBadcase contributors。

AGPL v3 要求：如果你修改本程序并通过网络向用户提供服务，必须向这些用户提供对应的完整源代码。详见许可证第 13 节。
